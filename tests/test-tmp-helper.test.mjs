import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildTestChildEnv,
  cleanupStaleManagedTempDirs,
  getTrackedTestTempDirs,
  hasGitInAncestors,
  makeTestTempDir,
  removeTestTempDir,
  resetTestTempRootCache,
  resolveTestTempRoot,
  resolveWorkspaceParent,
} from './helpers/test-tmp.mjs';

const HELPER_URL = pathToFileURL(fileURLToPath(new URL('./helpers/test-tmp.mjs', import.meta.url))).href;

function isSamePath(a, b) {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

test('resolves sibling .tmp-test for both main checkout and .worktrees checkout without ancestor .git', (t) => {
  const sandbox = makeTestTempDir('pt-helper-layout-');
  t.after(() => {
    removeTestTempDir(sandbox);
  });

  const wsParent = join(sandbox, 'IdeaProjects');
  const mainRepo = join(wsParent, 'antigravity-project-threads');
  const worktreeRepo = join(wsParent, '.worktrees', 'antigravity-project-threads', 'thr-308-test');
  mkdirSync(join(mainRepo, '.git'), { recursive: true });
  mkdirSync(worktreeRepo, { recursive: true });
  writeFileSync(join(worktreeRepo, '.git'), 'gitdir: ../../../../.git/worktrees/thr-308-test\n', 'utf8');

  assert.equal(isSamePath(resolveWorkspaceParent(mainRepo), wsParent), true);
  assert.equal(isSamePath(resolveWorkspaceParent(worktreeRepo), wsParent), true);

  const mainTmp = resolveTestTempRoot({ repoRoot: mainRepo, env: {} });
  const wtTmp = resolveTestTempRoot({ repoRoot: worktreeRepo, env: {} });
  const expectedTmp = join(wsParent, '.tmp-test');

  assert.equal(isSamePath(mainTmp, expectedTmp), true);
  assert.equal(isSamePath(wtTmp, expectedTmp), true);
  assert.equal(hasGitInAncestors(mainTmp), false);
  assert.equal(existsSync(mainTmp), true);

  // Also verify real current checkout resolves outside any git repo
  const realRoot = resolveTestTempRoot();
  assert.equal(hasGitInAncestors(realRoot), false);
});

test('falls back to os.tmpdir() when ancestor chain contains .git or workspace parent is not writable', (t) => {
  const sandbox = makeTestTempDir('pt-helper-fallback-');
  t.after(() => {
    removeTestTempDir(sandbox);
  });

  // 1. Nested inside an outer Git repo (both main and worktree forms)
  const outerGitRoot = join(sandbox, 'outer-git');
  mkdirSync(join(outerGitRoot, '.git'), { recursive: true });

  const nestedMain = join(outerGitRoot, 'sub', 'antigravity-project-threads');
  const nestedWt = join(outerGitRoot, '.worktrees', 'antigravity-project-threads', 'thr-999');
  mkdirSync(join(nestedMain, '.git'), { recursive: true });
  mkdirSync(nestedWt, { recursive: true });

  const fallbackMain = resolveTestTempRoot({ repoRoot: nestedMain, env: {} });
  const fallbackWt = resolveTestTempRoot({ repoRoot: nestedWt, env: {} });
  assert.equal(isSamePath(fallbackMain, tmpdir()), true);
  assert.equal(isSamePath(fallbackWt, tmpdir()), true);
  assert.equal(existsSync(join(outerGitRoot, 'sub', '.tmp-test')), false);
  assert.equal(existsSync(join(outerGitRoot, '.tmp-test')), false);

  // 2. Non-writable workspace parent (e.g. CI read-only root) falls back to os.tmpdir()
  const cleanParent = join(sandbox, 'ci-ro-parent');
  const cleanRepo = join(cleanParent, 'APT');
  mkdirSync(cleanRepo, { recursive: true });

  const roFallback = resolveTestTempRoot({
    repoRoot: cleanRepo,
    env: {},
    probeWritable: () => false,
  });
  assert.equal(isSamePath(roFallback, tmpdir()), true);
  assert.equal(existsSync(join(cleanParent, '.tmp-test')), false);

  // 3. Fallback makeTestTempDir still applies safe pt- prefix and tracks/cleans up in os.tmpdir()
  const fallbackCreated = makeTestTempDir('custom-prefix-', {
    repoRoot: nestedMain,
    env: {},
  });
  assert.equal(isSamePath(dirname(fallbackCreated), tmpdir()), true);
  assert.match(fallbackCreated, /[\\/]pt-custom-prefix-/);
  assert.equal(getTrackedTestTempDirs().some((p) => isSamePath(p, fallbackCreated)), true);
  assert.equal(removeTestTempDir(fallbackCreated), true);
  assert.equal(existsSync(fallbackCreated), false);
  assert.equal(getTrackedTestTempDirs().some((p) => isSamePath(p, fallbackCreated)), false);
});

test('APT_TEST_TMPDIR override takes precedence when writable without ancestor .git, and rejects unsafe overrides', (t) => {
  const sandbox = makeTestTempDir('pt-helper-env-');
  const prevEnv = process.env.APT_TEST_TMPDIR;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.APT_TEST_TMPDIR;
    else process.env.APT_TEST_TMPDIR = prevEnv;
    resetTestTempRootCache();
    removeTestTempDir(sandbox);
  });

  const validOverride = join(sandbox, 'custom-tmp-root');
  const wsParent = join(sandbox, 'ws-parent');
  const repoRoot = join(wsParent, 'repo');
  mkdirSync(repoRoot, { recursive: true });

  process.env.APT_TEST_TMPDIR = validOverride;
  resetTestTempRootCache();
  assert.equal(isSamePath(resolveTestTempRoot(), validOverride), true);
  assert.equal(existsSync(validOverride), true);

  // Unsafe override inside a git repo is ignored in favor of sibling .tmp-test
  const gitOverrideParent = join(sandbox, 'git-override-repo');
  mkdirSync(join(gitOverrideParent, '.git'), { recursive: true });
  const badOverride = join(gitOverrideParent, 'inside-git-tmp');
  const resolved = resolveTestTempRoot({
    repoRoot,
    env: { APT_TEST_TMPDIR: badOverride },
  });
  assert.equal(isSamePath(resolved, join(wsParent, '.tmp-test')), true);
  assert.equal(existsSync(badOverride), false);

  // Override pointing to an existing regular file is also rejected cleanly
  const fileAsTmp = join(sandbox, 'not-a-dir');
  writeFileSync(fileAsTmp, 'file', 'utf8');
  const resolvedAfterFile = resolveTestTempRoot({
    repoRoot,
    env: { APT_TEST_TMPDIR: fileAsTmp },
  });
  assert.equal(isSamePath(resolvedAfterFile, join(wsParent, '.tmp-test')), true);
});

test('removeTestTempDir removes nested Windows read-only .git/objects, retries on EPERM/EBUSY, preserves symlink targets, and refuses untracked paths', (t) => {
  const externalKeep = makeTestTempDir('pt-helper-ext-keep-');
  t.after(() => {
    removeTestTempDir(externalKeep);
  });
  const keepFile = join(externalKeep, 'do-not-delete.txt');
  writeFileSync(keepFile, 'precious', 'utf8');

  // 1. Real read-only files & nested .git/objects layout
  const roDir = makeTestTempDir('pt-helper-ro-');
  const objectsDir = join(roDir, '.git', 'objects', 'ab');
  mkdirSync(objectsDir, { recursive: true });
  const roObj = join(objectsDir, '0123456789abcdef');
  writeFileSync(roObj, 'pack-obj', 'utf8');
  chmodSync(roObj, 0o444);

  // Also link externalKeep inside roDir (when symlinks/junctions are permitted) to ensure cleanup never traverses target
  let linked = false;
  const linkPath = join(roDir, 'ext-link');
  try {
    symlinkSync(externalKeep, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    // Ignore if symlink creation is disallowed
  }

  let simulatedFirstEperm = false;
  const ok = removeTestTempDir(roDir, {
    rmSyncFn(target, opts) {
      if (!simulatedFirstEperm) {
        simulatedFirstEperm = true;
        const err = new Error('EPERM: simulated Windows read-only lock');
        err.code = 'EPERM';
        throw err;
      }
      return rmSync(target, opts);
    },
  });

  assert.equal(simulatedFirstEperm, true);
  assert.equal(ok, true);
  assert.equal(existsSync(roDir), false);
  assert.equal(getTrackedTestTempDirs().some((p) => isSamePath(p, roDir)), false);
  assert.equal(existsSync(keepFile), true, 'cleanup must never traverse into symlink/junction targets');
  assert.equal(readFileSync(keepFile, 'utf8'), 'precious');
  if (linked) {
    assert.equal(existsSync(linkPath), false);
  }

  // 2. Persistent lock must not throw or fail a passing test, while clearing trackedTempDirs
  const lockedDir = makeTestTempDir('pt-helper-locked-');
  const lockRemoved = removeTestTempDir(lockedDir, {
    rmSyncFn() {
      const err = new Error('EBUSY: simulated persistent handle');
      err.code = 'EBUSY';
      throw err;
    },
  });
  assert.equal(lockRemoved, false);
  assert.equal(getTrackedTestTempDirs().some((p) => isSamePath(p, lockedDir)), false);
  // Real cleanup via tracked child or direct re-track
  rmSync(lockedDir, { recursive: true, force: true });

  // 3. Untracked paths and protected roots must be refused
  const foreignDir = join(externalKeep, 'not-tracked-directly');
  // Create a sibling outside trackedTempDirs under tmpdir directly to verify boundary refusal
  const foreignTmp = join(tmpdir(), `foreign-non-pt-${process.pid}-${Date.now()}`);
  mkdirSync(foreignTmp, { recursive: true });
  try {
    assert.equal(removeTestTempDir(foreignTmp), false);
    assert.equal(existsSync(foreignTmp), true);
    assert.equal(removeTestTempDir(tmpdir()), false);
    assert.equal(removeTestTempDir(resolveTestTempRoot()), false);
  } finally {
    rmSync(foreignTmp, { recursive: true, force: true });
  }
  assert.equal(existsSync(foreignDir), false);
});

test('cleanupStaleManagedTempDirs cleans only stale pt-/apt- dirs inside managed root and refuses os.tmpdir()', (t) => {
  const managedRoot = makeTestTempDir('pt-helper-stale-root-');
  t.after(() => {
    removeTestTempDir(managedRoot);
  });

  const stalePt = join(managedRoot, 'pt-old-leak-1');
  const staleApt = join(managedRoot, 'apt-old-leak-2');
  const freshPt = join(managedRoot, 'pt-fresh-3');
  const nonPtDir = join(managedRoot, 'user-other-dir');
  mkdirSync(join(stalePt, '.git', 'objects'), { recursive: true });
  writeFileSync(join(stalePt, '.git', 'objects', 'ro'), 'x', 'utf8');
  chmodSync(join(stalePt, '.git', 'objects', 'ro'), 0o444);
  mkdirSync(staleApt, { recursive: true });
  mkdirSync(freshPt, { recursive: true });
  mkdirSync(nonPtDir, { recursive: true });

  const nowMs = Date.now();
  const oldTime = new Date(nowMs - 120_000);
  utimesSync(stalePt, oldTime, oldTime);
  utimesSync(staleApt, oldTime, oldTime);
  utimesSync(nonPtDir, oldTime, oldTime);

  const res = cleanupStaleManagedTempDirs({
    managedRoot,
    maxAgeMs: 60_000,
    nowMs,
  });

  assert.equal(existsSync(stalePt), false);
  assert.equal(existsSync(staleApt), false);
  assert.equal(existsSync(freshPt), true);
  assert.equal(existsSync(nonPtDir), true);
  assert.equal(res.removed.length, 2);

  // Refuses os.tmpdir() directly
  const guardRes = cleanupStaleManagedTempDirs({
    managedRoot: tmpdir(),
    maxAgeMs: 0,
    nowMs,
  });
  assert.deepEqual(guardRes.removed, []);
  assert.deepEqual(guardRes.skipped, ['unsafe_or_system_tmpdir_guard']);
});

test('buildTestChildEnv redirects TEMP/TMP/TMPDIR case-insensitively and process exit hook auto-cleans leaked dirs', () => {
  const childEnv = buildTestChildEnv(
    { CUSTOM_FLAG: '1' },
    {
      baseEnv: {
        Path: process.env.Path || process.env.PATH || '',
        Temp: 'C:\\Windows\\ShouldBeReplaced',
        tmp: 'C:\\Windows\\ShouldBeReplacedToo',
        TMPDIR: '/tmp/replace',
      },
    },
  );
  assert.equal('Temp' in childEnv, false);
  assert.equal('tmp' in childEnv, false);
  assert.equal(isSamePath(childEnv.TEMP, resolveTestTempRoot()), true);
  assert.equal(isSamePath(childEnv.TMP, resolveTestTempRoot()), true);
  assert.equal(isSamePath(childEnv.TMPDIR, resolveTestTempRoot()), true);
  assert.equal(childEnv.CUSTOM_FLAG, '1');

  // Spawn a real child process that creates a temp dir without manually removing it,
  // verifying the process.on('exit') hook removes it on exit.
  const probeScript = `
    import { makeTestTempDir } from ${JSON.stringify(HELPER_URL)};
    const leaked = makeTestTempDir('pt-exit-hook-');
    process.stdout.write(leaked);
  `;
  const createdByChild = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    env: buildTestChildEnv(),
    encoding: 'utf8',
  }).trim();

  assert.match(createdByChild, /[\\/]pt-exit-hook-/);
  assert.equal(lstatSync(createdByChild, { throwIfNoEntry: false }), undefined);
  assert.equal(existsSync(createdByChild), false);
});
