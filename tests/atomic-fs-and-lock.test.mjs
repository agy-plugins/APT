import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireOperationLock,
  assertPinnedPath,
  atomicWriteFile,
  atomicWriteFileSync,
  atomicWriteJson,
  atomicWriteJsonSync,
  copyTree,
  inspectOperationLockSync,
  LOCK_LINK_FALLBACK_CODES,
  readRegularJsonSync,
  removeTreeEntries,
  renameWithRetry,
  statFingerprint,
  synchronizeTree,
} from '../lib/atomic-fs.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      removeTreeEntries(dir, { preserveRoot: false });
    } catch {
      // ignore temp cleanup errors
    }
  });
  return dir;
}

function tryCreateSymlink(target, linkPath, type = 'dir') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && type === 'dir' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      try {
        fs.symlinkSync(target, linkPath, 'junction');
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

test('atomicWriteFile & atomicWriteJson handle retries on EPERM/EBUSY/EACCES and refuse symlinks', async (t) => {
  const root = makeTempDir(t, 'apt-atomic-');
  const fileA = path.join(root, 'nested', 'cfg.json');

  await atomicWriteJson(fileA, { ok: true, count: 1 }, { mode: 0o600 });
  const parsed = readRegularJsonSync(fileA);
  assert.deepEqual(parsed.data, { ok: true, count: 1 });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(fileA).mode & 0o777, 0o600);
  }

  // Simulated Windows transient EPERM / EBUSY / EACCES retries on rename
  const fileB = path.join(root, 'retry.txt');
  const errs = ['EPERM', 'EBUSY', 'EACCES'];
  let renameAttempts = 0;
  const flakyFs = {
    ...fs,
    renameSync(oldP, newP) {
      if (renameAttempts < errs.length) {
        const err = new Error(`simulated ${errs[renameAttempts]}`);
        err.code = errs[renameAttempts];
        renameAttempts += 1;
        throw err;
      }
      return fs.renameSync(oldP, newP);
    },
  };
  await atomicWriteFile(fileB, 'recovered-after-retry', {
    fsOps: flakyFs,
    maxRetries: 5,
    retryDelayMs: 5,
  });
  assert.equal(renameAttempts, 3);
  assert.equal(fs.readFileSync(fileB, 'utf8'), 'recovered-after-retry');

  // Symlink target must be rejected
  const symPath = path.join(root, 'link.json');
  if (tryCreateSymlink(fileA, symPath, 'file')) {
    await assert.rejects(
      () => atomicWriteJson(symPath, { hacked: true }),
      (err) => err?.code === 'ERR_SYMLINK_REJECTED',
    );
  }
});

test('acquireOperationLock supports linkSync, fallback codes to wx, .reap fingerprint verification, and non-stale release guard', async (t) => {
  const root = makeTempDir(t, 'apt-lock-');
  const lockPath = path.join(root, 'update.lock');

  // 1. Primary linkSync publish & contention rejection
  const lock1 = await acquireOperationLock(lockPath, {
    kind: 'bundle-update',
    pid: process.pid,
    lockNonce: 'nonce-1',
  });
  assert.equal(lock1.acquired, true);
  assert.equal(lock1.method, 'link');
  assert.equal(inspectOperationLockSync(lockPath).busy, true);

  const contended = await acquireOperationLock(lockPath, { pid: process.pid });
  assert.equal(contended.acquired, false);
  assert.equal(contended.reason, 'lock_held');

  await lock1.update({ stage: 'handed_off', lockNonce: 'nonce-1' });
  assert.equal(lock1.verify() !== false, true);
  assert.equal(readRegularJsonSync(lockPath).data.stage, 'handed_off');
  assert.equal(lock1.release(), true);
  assert.equal(fs.existsSync(lockPath), false);

  // 2. linkSync fallback codes (EPERM/ENOTSUP/EOPNOTSUPP/ENOSYS/EXDEV/EINVAL/EMLINK) drop cleanly to wx
  for (const code of LOCK_LINK_FALLBACK_CODES) {
    const codeLockPath = path.join(root, `fallback-${code}.lock`);
    const fallbackFs = {
      ...fs,
      linkSync() {
        const err = new Error(`simulated ${code}`);
        err.code = code;
        throw err;
      },
    };
    const lck = await acquireOperationLock(
      codeLockPath,
      { pid: process.pid },
      { fsOps: fallbackFs },
    );
    assert.equal(lck.acquired, true, `Expected wx fallback success for ${code}`);
    assert.equal(lck.method, 'wx');
    assert.equal(lck.release(), true);
  }

  // 3. Dead-PID lock reclaim via .reap + stat fingerprint check; stale handle cannot release new owner
  atomicWriteJsonSync(lockPath, {
    token: 'dead-token',
    lockNonce: 'dead-nonce',
    pid: 999999,
    createdAtMs: 100,
    updatedAtMs: 100,
  });
  const aliveSet = new Set([process.pid]);
  const reclaimed = await acquireOperationLock(
    lockPath,
    { pid: process.pid, lockNonce: 'live-nonce' },
    { isProcessAlive: (pid) => aliveSet.has(pid) },
  );
  assert.equal(reclaimed.acquired, true);
  assert.equal(reclaimed.payload.lockNonce, 'live-nonce');

  // If lock file changes unexpectedly before release (e.g. reclaimed by newer job), old handle refuses unlink
  const currentData = readRegularJsonSync(lockPath).data;
  atomicWriteJsonSync(lockPath, { ...currentData, token: 'someone-else-token' });
  assert.equal(reclaimed.release(), false);
  assert.equal(fs.existsSync(lockPath), true);
  fs.unlinkSync(lockPath);

  // 4. Stale lock (even alive PID) reclaimed when updatedAtMs exceeds staleMs,
  //    AND .reap aborts unlink if lock fingerprint changes mid-reap
  let virtualNow = 10_000;
  atomicWriteJsonSync(lockPath, {
    token: 'old-live-token',
    lockNonce: 'old-live',
    pid: process.pid,
    createdAtMs: 1000,
    updatedAtMs: 1000,
  });
  let flippedDuringReap = false;
  const raceFs = {
    ...fs,
    openSync(p, flags, mode) {
      const fd = fs.openSync(p, flags, mode);
      if (String(p).endsWith('.reap') && !flippedDuringReap) {
        flippedDuringReap = true;
        // Simulate concurrent replacement of lockPath right after snapshot capture
        atomicWriteJsonSync(lockPath, {
          token: 'brand-new-owner',
          lockNonce: 'brand-new',
          pid: process.pid,
          createdAtMs: virtualNow,
          updatedAtMs: virtualNow,
        });
      }
      return fd;
    },
  };
  const raceAttempt = await acquireOperationLock(
    lockPath,
    { pid: process.pid },
    {
      fsOps: raceFs,
      isProcessAlive: () => true,
      now: () => virtualNow,
      staleMs: 5000,
    },
  );
  assert.equal(raceAttempt.acquired, false);
  assert.equal(readRegularJsonSync(lockPath).data.token, 'brand-new-owner');
  fs.unlinkSync(lockPath);
});

test('assertPinnedPath validates physical dev:ino containment and rejects escapes and symlinks', (t) => {
  const root = makeTempDir(t, 'apt-pin-');
  const pluginsDir = path.join(root, 'plugins');
  const aptDir = path.join(pluginsDir, 'apt');
  fs.mkdirSync(aptDir, { recursive: true });
  const targetFile = path.join(aptDir, 'plugin.json');
  atomicWriteJsonSync(targetFile, { name: 'apt', version: '3.1.0' });

  const pinned = assertPinnedPath(aptDir, pluginsDir, { requireDirectory: true });
  assert.equal(pinned.exists, true);
  assert.ok(pinned.targetDevIno);

  assert.throws(
    () => assertPinnedPath(path.join(root, 'outside.txt'), pluginsDir, { allowMissing: true }),
    (err) => err?.code === 'ERR_PATH_ESCAPE',
  );
  assert.throws(
    () =>
      assertPinnedPath(aptDir, pluginsDir, {
        expectedTargetStats: { dev: '999999', ino: '888888' },
      }),
    (err) => err?.code === 'ERR_PINNED_IDENTITY_MISMATCH',
  );

  const outsideTarget = path.join(root, 'real-outside');
  fs.mkdirSync(outsideTarget, { recursive: true });
  const symPlugin = path.join(pluginsDir, 'sym-apt');
  if (tryCreateSymlink(outsideTarget, symPlugin, 'dir')) {
    assert.throws(
      () => assertPinnedPath(symPlugin, pluginsDir, { requireDirectory: true }),
      (err) => err?.code === 'ERR_SYMLINK_REJECTED',
    );
  }
});

test('Hand-written non-ASCII tree ops (copyTree/synchronizeTree/removeTreeEntries) avoid fs.rmSync/cpSync and reject symlinks', async (t) => {
  const root = makeTempDir(t, 'apt-tree-');
  const atomicSrc = fs.readFileSync(new URL('../lib/atomic-fs.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(atomicSrc, /\brmSync\s*\(|\bcpSync\s*\(|\bfs\.rm\s*\(|\bfs\.cp\s*\(/);

  const srcDir = path.join(root, '源码-v2');
  const dstDir = path.join(root, '目标-安装');
  fs.mkdirSync(path.join(srcDir, '子目录-αβγ'), { recursive: true });
  fs.mkdirSync(path.join(dstDir, '旧目录-删除'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'plugin.json'), '{"name":"apt","version":"3.2.0"}\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, '子目录-αβγ', '说明-文档.txt'), '新内容', 'utf8');
  fs.writeFileSync(path.join(dstDir, 'plugin.json'), '{"name":"apt","version":"3.1.0"}\n', 'utf8');
  fs.writeFileSync(path.join(dstDir, '旧目录-删除', 'legacy.txt'), 'stale', 'utf8');

  const syncStats = synchronizeTree(srcDir, dstDir);
  assert.equal(syncStats.copiedFiles, 2);
  assert.ok(syncStats.removedFiles >= 1);
  assert.equal(fs.existsSync(path.join(dstDir, '旧目录-删除')), false);
  assert.equal(fs.readFileSync(path.join(dstDir, '子目录-αβγ', '说明-文档.txt'), 'utf8'), '新内容');

  const backupDir = path.join(root, '备份-αβγ');
  const copyStats = copyTree(dstDir, backupDir, { cleanTarget: true });
  assert.equal(copyStats.copiedFiles, 2);
  assert.equal(fs.readFileSync(path.join(backupDir, '子目录-αβγ', '说明-文档.txt'), 'utf8'), '新内容');

  // Symlink inside tree must be refused immediately
  const linkInside = path.join(srcDir, 'bad-link.txt');
  if (tryCreateSymlink(path.join(srcDir, 'plugin.json'), linkInside, 'file')) {
    assert.throws(
      () => copyTree(srcDir, path.join(root, 'should-fail')),
      (err) => err?.code === 'ERR_SYMLINK_REJECTED',
    );
    fs.unlinkSync(linkInside);
  }

  // renameWithRetry tolerates transient EBUSY/EPERM
  let renames = 0;
  const srcRename = path.join(root, 'rename-a');
  const dstRename = path.join(root, 'rename-b');
  fs.mkdirSync(srcRename);
  await renameWithRetry(srcRename, dstRename, {
    maxRetries: 4,
    retryDelayMs: 5,
    fsOps: {
      ...fs,
      renameSync(a, b) {
        if (renames === 0) {
          renames += 1;
          const err = new Error('busy');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.renameSync(a, b);
      },
    },
  });
  assert.equal(fs.existsSync(dstRename), true);

  const rmRes = removeTreeEntries(backupDir);
  assert.ok(rmRes.removedFiles >= 2);
  assert.equal(fs.existsSync(backupDir), false);
});

test('Windows EPERM resilience: default atomicWriteFile and lock.update() survive 8 consecutive EPERM retries and handle 25 rapid lock cycles', async (t) => {
  const root = makeTempDir(t, 'apt-eperm-stress-');
  const winOpt = process.platform === 'win32' ? {} : { platform: 'win32' };

  // 1. Default atomicWriteFile & atomicWriteFileSync survive 8 consecutive EPERM faults and succeed on attempt 9
  const fileRetry8 = path.join(root, 'retry-8.json');
  let fileAttempts = 0;
  const flakyFileFs = {
    ...fs,
    renameSync(oldP, newP) {
      if (fileAttempts < 8) {
        fileAttempts += 1;
        const err = new Error(`Defender scan lock ${fileAttempts}`);
        err.code = 'EPERM';
        throw err;
      }
      return fs.renameSync(oldP, newP);
    },
  };
  await atomicWriteFile(fileRetry8, '{"ok":true}\n', { fsOps: flakyFileFs, ...winOpt });
  assert.equal(fileAttempts, 8);
  assert.deepEqual(readRegularJsonSync(fileRetry8).data, { ok: true });

  const syncRetry8 = path.join(root, 'sync-retry-8.json');
  let syncAttempts = 0;
  const flakySyncFs = {
    ...fs,
    renameSync(oldP, newP) {
      if (syncAttempts < 8) {
        syncAttempts += 1;
        const err = new Error(`Defender sync scan lock ${syncAttempts}`);
        err.code = 'EPERM';
        throw err;
      }
      return fs.renameSync(oldP, newP);
    },
  };
  atomicWriteFileSync(syncRetry8, '{"syncOk":true}\n', { fsOps: flakySyncFs, ...winOpt });
  assert.equal(syncAttempts, 8);
  assert.deepEqual(readRegularJsonSync(syncRetry8).data, { syncOk: true });

  // 2. acquireOperationLock -> lock.update() survives 8 consecutive EPERM faults on renameSync using its robust retry defaults
  const lockPath = path.join(root, 'update.lock');
  let lockUpdateAttempts = 0;
  let updating = false;
  const flakyLockFs = {
    ...fs,
    renameSync(oldP, newP) {
      if (updating && path.resolve(newP) === path.resolve(lockPath) && lockUpdateAttempts < 8) {
        lockUpdateAttempts += 1;
        const err = new Error(`Defender scanning update.lock (${lockUpdateAttempts})`);
        err.code = 'EPERM';
        throw err;
      }
      return fs.renameSync(oldP, newP);
    },
  };
  const lock = await acquireOperationLock(
    lockPath,
    { kind: 'bundle-update', pid: process.pid, lockNonce: 'nonce-eperm-8' },
    { fsOps: flakyLockFs, ...winOpt },
  );
  assert.equal(lock.acquired, true);
  updating = true;
  await lock.update({ stage: 'handed_off', pid: process.pid, lockNonce: 'nonce-eperm-8' });
  updating = false;
  assert.equal(lockUpdateAttempts, 8);
  assert.equal(readRegularJsonSync(lockPath).data.stage, 'handed_off');
  assert.equal(lock.release(), true);

  // 3. Explicit caller maxRetries continues to take precedence over Windows defaults
  let customAttempts = 0;
  const alwaysFailFs = {
    ...fs,
    renameSync() {
      customAttempts += 1;
      const err = new Error('persistent EPERM');
      err.code = 'EPERM';
      throw err;
    },
  };
  await assert.rejects(
    () =>
      atomicWriteFile(path.join(root, 'custom-limit.txt'), 'x', {
        fsOps: alwaysFailFs,
        maxRetries: 2,
        retryDelayMs: 5,
      }),
    (err) => err?.code === 'EPERM',
  );
  assert.equal(customAttempts, 3, 'maxRetries=2 means 1 initial + 2 retries = 3 total attempts');

  // 4. 25 back-to-back acquire -> update -> release cycles on the exact same NTFS lockPath
  for (let i = 0; i < 25; i += 1) {
    const l = await acquireOperationLock(lockPath, {
      pid: process.pid,
      lockNonce: `stress-${i}`,
      iteration: i,
    });
    assert.equal(l.acquired, true, `Cycle ${i} failed acquire`);
    await l.update({ stage: 'handed_off', iteration: i });
    assert.equal(readRegularJsonSync(lockPath).data.iteration, i);
    assert.equal(l.release(), true, `Cycle ${i} failed release`);
  }
  assert.equal(fs.existsSync(lockPath), false);
});
