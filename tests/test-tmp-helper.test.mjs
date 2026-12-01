import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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

  // 3. Fallback makeTestTempDir still applies safe pt- prefix and tracks/cleans up without touching real %TEMP%
  const simOsTmp = join(sandbox, 'sim-os-tmpdir');
  const fallbackCreated = makeTestTempDir('custom-prefix-', {
    repoRoot: nestedMain,
    env: {},
    fallbackTmpDir: simOsTmp,
  });
  assert.equal(isSamePath(dirname(fallbackCreated), simOsTmp), true);
  assert.match(fallbackCreated, /[\\/]pt-custom-prefix-/);
  assert.equal(getTrackedTestTempDirs().some((p) => isSamePath(p, fallbackCreated)), true);
  assert.equal(removeTestTempDir(fallbackCreated), true);
  assert.equal(existsSync(fallbackCreated), false);
  assert.equal(getTrackedTestTempDirs().some((p) => isSamePath(p, fallbackCreated)), false);
});

test('APT_TEST_TMPDIR override rejects relative, drive-relative, protected-root, dangling-symlink, and git-nested paths, and rolls back failed multi-level dir chains', (t) => {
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
  const expectedSiblingTmp = join(wsParent, '.tmp-test');
  mkdirSync(repoRoot, { recursive: true });

  process.env.APT_TEST_TMPDIR = validOverride;
  resetTestTempRootCache();
  assert.equal(isSamePath(resolveTestTempRoot(), validOverride), true);
  assert.equal(existsSync(validOverride), true);

  // Relative & Windows drive-relative overrides are rejected cleanly
  for (const relOverride of ['relative/tmp-dir', './dot-rel', 'C:drive-rel-tmp']) {
    const resolvedRel = resolveTestTempRoot({
      repoRoot,
      env: { APT_TEST_TMPDIR: relOverride },
    });
    assert.equal(isSamePath(resolvedRel, expectedSiblingTmp), true, `relative override must be rejected: ${relOverride}`);
  }

  // Protected root paths (filesystem root, homedir, workspaceParent) are rejected
  const fsRoot = dirname(resolve(sandbox));
  const topRoot = (() => {
    let cur = resolve(sandbox);
    while (dirname(cur) !== cur) cur = dirname(cur);
    return cur;
  })();
  assert.notEqual(fsRoot, '');
  for (const protectedPath of [topRoot, homedir(), wsParent]) {
    const resolvedProt = resolveTestTempRoot({
      repoRoot,
      env: { APT_TEST_TMPDIR: protectedPath },
    });
    assert.equal(
      isSamePath(resolvedProt, expectedSiblingTmp),
      true,
      `protected path override must be rejected: ${protectedPath}`,
    );
  }

  // Unsafe override inside a git repo is ignored without creating nested empty dirs
  const gitOverrideParent = join(sandbox, 'git-override-repo');
  mkdirSync(join(gitOverrideParent, '.git'), { recursive: true });
  const badOverride = join(gitOverrideParent, 'nested-a', 'inside-git-tmp');
  const resolved = resolveTestTempRoot({
    repoRoot,
    env: { APT_TEST_TMPDIR: badOverride },
  });
  assert.equal(isSamePath(resolved, expectedSiblingTmp), true);
  assert.equal(existsSync(join(gitOverrideParent, 'nested-a')), false);

  // Multi-level non-existent chain rolls back completely when write probe fails
  const deepChain = join(sandbox, 'rollback-a', 'rollback-b', 'rollback-c');
  const resolvedAfterProbeFail = resolveTestTempRoot({
    repoRoot,
    env: { APT_TEST_TMPDIR: deepChain },
    probeWritable: (dir) => !isSamePath(dir, deepChain),
  });
  assert.equal(isSamePath(resolvedAfterProbeFail, expectedSiblingTmp), true);
  assert.equal(existsSync(join(sandbox, 'rollback-a')), false, 'must roll back entire newly created directory chain');

  // Override pointing to an existing regular file is also rejected cleanly
  const fileAsTmp = join(sandbox, 'not-a-dir');
  writeFileSync(fileAsTmp, 'file', 'utf8');
  const resolvedAfterFile = resolveTestTempRoot({
    repoRoot,
    env: { APT_TEST_TMPDIR: fileAsTmp },
  });
  assert.equal(isSamePath(resolvedAfterFile, expectedSiblingTmp), true);

  // Dangling symlink in ancestor chain fails closed in hasGitInAncestors & override validation
  const missingTarget = join(sandbox, 'missing-target-dir');
  const danglingLink = join(sandbox, 'dangling-link');
  let danglingCreated = false;
  try {
    symlinkSync(missingTarget, danglingLink, process.platform === 'win32' ? 'junction' : 'dir');
    danglingCreated = true;
  } catch {
    danglingCreated = false;
  }
  if (danglingCreated) {
    assert.equal(hasGitInAncestors(danglingLink), true, 'dangling symlink must fail closed');
    assert.equal(hasGitInAncestors(join(danglingLink, 'sub')), true, 'descendant under dangling symlink must fail closed');
    const resolvedAfterDangling = resolveTestTempRoot({
      repoRoot,
      env: { APT_TEST_TMPDIR: join(danglingLink, 'sub') },
    });
    assert.equal(isSamePath(resolvedAfterDangling, expectedSiblingTmp), true);
  }

  // Symlink pointing to a protected root (workspaceParent) is also rejected via physical realpath
  const linkToWsParent = join(sandbox, 'link-to-ws-parent');
  let wsLinkCreated = false;
  try {
    symlinkSync(wsParent, linkToWsParent, process.platform === 'win32' ? 'junction' : 'dir');
    wsLinkCreated = true;
  } catch {
    wsLinkCreated = false;
  }
  if (wsLinkCreated) {
    const resolvedLinkProt = resolveTestTempRoot({
      repoRoot,
      env: { APT_TEST_TMPDIR: linkToWsParent },
    });
    assert.equal(isSamePath(resolvedLinkProt, expectedSiblingTmp), true);
  }
});

test('removeTestTempDir removes nested Windows read-only .git/objects, retries on EPERM/EBUSY, blocks intermediate symlink/junction traversal, and refuses untracked paths', (t) => {
  const externalKeep = makeTestTempDir('pt-helper-ext-keep-');
  t.after(() => {
    removeTestTempDir(externalKeep);
  });
  const keepSecretDir = join(externalKeep, 'secret-dir');
  mkdirSync(keepSecretDir, { recursive: true });
  const keepFile = join(keepSecretDir, 'do-not-delete.txt');
  writeFileSync(keepFile, 'precious', 'utf8');

  // 1. Real read-only files & nested .git/objects layout (fast maxRetries:0 probe then clearReadOnly + retry)
  const roDir = makeTestTempDir('pt-helper-ro-');
  const objectsDir = join(roDir, '.git', 'objects', 'ab');
  mkdirSync(objectsDir, { recursive: true });
  const roObj = join(objectsDir, '0123456789abcdef');
  writeFileSync(roObj, 'pack-obj', 'utf8');
  chmodSync(roObj, 0o444);

  // Link externalKeep inside roDir to verify roDir removal never traverses symlink/junction target
  let linked = false;
  const linkPath = join(roDir, 'ext-link');
  try {
    symlinkSync(externalKeep, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    // Ignore if symlink creation is disallowed
  }

  const rmCalls = [];
  const ok = removeTestTempDir(roDir, {
    maxRetries: 5,
    retryDelay: 25,
    rmSyncFn(target, opts) {
      rmCalls.push({ ...opts });
      if (rmCalls.length === 1) {
        const err = new Error('EPERM: simulated Windows read-only lock');
        err.code = 'EPERM';
        throw err;
      }
      return rmSync(target, opts);
    },
  });

  assert.equal(rmCalls.length, 2);
  assert.equal(rmCalls[0].maxRetries, 0, 'first attempt must be fast without retry delay');
  assert.equal(rmCalls[1].maxRetries, 5, 'second attempt after read-only clear uses configured maxRetries');
  assert.equal(ok, true);
  assert.equal(existsSync(roDir), false);
  assert.equal(getTrackedTestTempDirs().some((p) => isSamePath(p, roDir)), false);
  assert.equal(existsSync(keepFile), true, 'cleanup must never traverse into symlink/junction targets');
  assert.equal(readFileSync(keepFile, 'utf8'), 'precious');
  if (linked) {
    assert.equal(existsSync(linkPath), false);
  }

  // 2. Intermediate symlink / Windows junction traversal inside tracked child is strictly refused
  const parentTracked = makeTestTempDir('pt-helper-mid-sym-');
  t.after(() => {
    removeTestTempDir(parentTracked);
  });
  const midLink = join(parentTracked, 'mid-link');
  let midLinked = false;
  try {
    symlinkSync(externalKeep, midLink, process.platform === 'win32' ? 'junction' : 'dir');
    midLinked = true;
  } catch {
    midLinked = false;
  }
  if (midLinked) {
    assert.equal(removeTestTempDir(join(midLink, 'secret-dir')), false);
    assert.equal(existsSync(keepFile), true, 'intermediate junction/symlink must never delete target child');
  }

  // 3. Persistent lock must not throw or fail a passing test, while clearing trackedTempDirs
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
  rmSync(lockedDir, { recursive: true, force: true });

  // 4. Untracked paths and protected roots must be refused (created in managed root, never touching system %TEMP%)
  const managedRoot = resolveTestTempRoot();
  const foreignUntracked = join(managedRoot, `foreign-non-pt-${process.pid}-${Date.now()}`);
  mkdirSync(foreignUntracked, { recursive: true });
  try {
    assert.equal(removeTestTempDir(foreignUntracked), false);
    assert.equal(existsSync(foreignUntracked), true);
    assert.equal(removeTestTempDir(tmpdir()), false);
    assert.equal(removeTestTempDir(homedir()), false);
    assert.equal(removeTestTempDir(managedRoot), false);
    const wsParent = resolveWorkspaceParent();
    if (wsParent) {
      assert.equal(removeTestTempDir(wsParent), false);
    }
  } finally {
    rmSync(foreignUntracked, { recursive: true, force: true });
  }
});

test('cleanupStaleManagedTempDirs cleans only stale pt-/apt- dirs, enforces strict maxAgeMs typing, and refuses protected roots including workspaceParent', (t) => {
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

  // Non-number maxAgeMs (null / '' / false) must safely fall back to 24h instead of 0ms!
  for (const invalidAge of [null, '', false, Number.NaN]) {
    const noopRes = cleanupStaleManagedTempDirs({
      managedRoot,
      maxAgeMs: invalidAge,
      nowMs,
    });
    assert.deepEqual(noopRes.removed, [], `invalid maxAgeMs=${String(invalidAge)} must not coerce to 0ms`);
    assert.equal(existsSync(stalePt), true);
    assert.equal(existsSync(freshPt), true);
  }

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

  // Refuses os.tmpdir(), homedir(), and workspaceParent (logical & symlinked physical)
  const wsParent = resolveWorkspaceParent();
  for (const guarded of [tmpdir(), homedir(), ...(wsParent ? [wsParent] : [])]) {
    const guardRes = cleanupStaleManagedTempDirs({
      managedRoot: guarded,
      maxAgeMs: 0,
      nowMs,
    });
    assert.deepEqual(guardRes.removed, []);
    assert.deepEqual(guardRes.skipped, ['unsafe_or_system_tmpdir_guard']);
  }

  if (wsParent) {
    const symToWs = join(managedRoot, 'sym-to-ws-parent');
    let symCreated = false;
    try {
      symlinkSync(wsParent, symToWs, process.platform === 'win32' ? 'junction' : 'dir');
      symCreated = true;
    } catch {
      symCreated = false;
    }
    if (symCreated) {
      const symGuardRes = cleanupStaleManagedTempDirs({
        managedRoot: symToWs,
        maxAgeMs: 0,
        nowMs,
      });
      assert.deepEqual(symGuardRes.removed, []);
      assert.deepEqual(symGuardRes.skipped, ['unsafe_or_system_tmpdir_guard']);
    }
  }
});

test('buildTestChildEnv isolates { tempRoot } by default, resolves Windows extraEnv casing collisions, and process exit hook cleans leaked dirs', (t) => {
  const sandbox = makeTestTempDir('pt-helper-child-env-');
  t.after(() => {
    removeTestTempDir(sandbox);
  });

  // 1. Without tempRoot, falls back to resolveTestTempRoot({ env: baseEnv }) regardless of outer APT_TEST_TMPDIR
  const baseNoOverride = {
    Path: process.env.Path || process.env.PATH || '',
    Temp: 'C:\\Windows\\ShouldBeReplaced',
    tmp: 'C:\\Windows\\ShouldBeReplacedToo',
    TMPDIR: '/tmp/replace',
    CustomVar: 'old-val',
    DeleteMe: 'to-remove',
  };
  const expectedNoOverrideRoot = resolveTestTempRoot({ env: baseNoOverride });
  const childEnvNoRoot = buildTestChildEnv(
    {
      CUSTOM_FLAG: '1',
      PATH: 'C:\\TestBin',
      customvar: 'new-val',
      deleteme: undefined,
    },
    { baseEnv: baseNoOverride, platform: 'win32' },
  );
  assert.equal('Temp' in childEnvNoRoot, false);
  assert.equal('tmp' in childEnvNoRoot, false);
  assert.equal('Path' in childEnvNoRoot, false, 'stale Windows Path key must be deleted when PATH is set');
  assert.equal('CustomVar' in childEnvNoRoot, false, 'stale Windows CustomVar must not shadow customvar');
  assert.equal('DeleteMe' in childEnvNoRoot, false, 'case-insensitive undefined extraEnv must delete DeleteMe');
  assert.equal(childEnvNoRoot.PATH, 'C:\\TestBin');
  assert.equal(childEnvNoRoot.customvar, 'new-val');
  assert.equal(isSamePath(childEnvNoRoot.TEMP, expectedNoOverrideRoot), true);
  assert.equal(isSamePath(childEnvNoRoot.TMP, expectedNoOverrideRoot), true);
  assert.equal(isSamePath(childEnvNoRoot.TMPDIR, expectedNoOverrideRoot), true);
  assert.equal(childEnvNoRoot.CUSTOM_FLAG, '1');

  // 2. baseEnv with explicit APT_TEST_TMPDIR override is honored cleanly even if outer process env differs
  const customOverrideRoot = join(sandbox, 'override-child-root');
  const childEnvOverride = buildTestChildEnv(
    {},
    { baseEnv: { ...baseNoOverride, APT_TEST_TMPDIR: customOverrideRoot } },
  );
  assert.equal(isSamePath(childEnvOverride.TEMP, customOverrideRoot), true);
  assert.equal(isSamePath(childEnvOverride.TMP, customOverrideRoot), true);
  assert.equal(isSamePath(childEnvOverride.TMPDIR, customOverrideRoot), true);

  // 3. Passing { tempRoot } defaults to isolateChildTmp=true (<tempRoot>/.child-tmp)
  const isolatedSandbox = join(sandbox, 'isolated-child-box');
  mkdirSync(isolatedSandbox, { recursive: true });
  const childEnvIsolated = buildTestChildEnv({}, { tempRoot: isolatedSandbox });
  const expectedChildTmp = join(isolatedSandbox, '.child-tmp');
  assert.equal(isSamePath(childEnvIsolated.TEMP, expectedChildTmp), true);
  assert.equal(isSamePath(childEnvIsolated.TMP, expectedChildTmp), true);
  assert.equal(isSamePath(childEnvIsolated.TMPDIR, expectedChildTmp), true);
  assert.equal(existsSync(expectedChildTmp), true);

  // Explicit isolateChildTmp: false skips creating .child-tmp
  const nonIsolatedSandbox = join(sandbox, 'non-isolated-box');
  mkdirSync(nonIsolatedSandbox, { recursive: true });
  const childEnvNonIso = buildTestChildEnv(
    {},
    { tempRoot: nonIsolatedSandbox, isolateChildTmp: false, baseEnv: baseNoOverride },
  );
  assert.equal(existsSync(join(nonIsolatedSandbox, '.child-tmp')), false);
  assert.equal(isSamePath(childEnvNonIso.TEMP, expectedNoOverrideRoot), true);

  // 4. Spawn a real child process that creates a temp dir without manually removing it,
  //    verifying the process.on('exit') hook removes it on exit.
  const probeScript = `
    import { makeTestTempDir } from ${JSON.stringify(HELPER_URL)};
    const leaked = makeTestTempDir('pt-exit-hook-');
    process.stdout.write(leaked);
  `;
  const createdByChild = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    env: buildTestChildEnv({}, { tempRoot: sandbox }),
    encoding: 'utf8',
  }).trim();

  assert.match(createdByChild, /[\\/]pt-exit-hook-/);
  assert.equal(lstatSync(createdByChild, { throwIfNoEntry: false }), undefined);
  assert.equal(existsSync(createdByChild), false);
});
