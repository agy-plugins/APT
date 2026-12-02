import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  BUSY_TIMEOUT_MS,
  closeStoreDb,
  configureStoreDbRuntime,
  DB_FILENAME,
  getDbArchivedEpoch,
  getDbPerfStats,
  getDbWriteEpoch,
  openRawDatabase,
  openStoreDb,
  queryScopeArchivedFingerprintInDb,
  queryThreadsByIds,
  resetDbPerfStats,
  runInWriteTransaction,
  runInWriteTransactionAsync,
  updateThreadFieldsOptimistic,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import {
  archiveThread,
  buildCachedStateSnapshot,
  cancelThread,
  getStorePerfCounters,
  initCoordinator,
  inspectWorktreeGit,
  invalidateWorktreeGitCache,
  listTasksForScope,
  loadRegistry,
  manageTasks,
  normalizeKey,
  resetStorePerfCaches,
  resolveGitExecutable,
  saveRegistry,
  syncThreads,
} from '../lib/store.mjs';
import {
  extractTranscriptDuration,
  extractTranscriptModel,
  extractTranscriptUsage,
  resetTranscriptCaches,
} from '../lib/transcript.mjs';

const WORKTREE_ROOT = resolve(import.meta.dirname, '..');

function makeIsolatedEnv(t, prefix = 'pt-i48-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'APT_GIT_MAX_CONCURRENCY',
    'APT_STATE_SYNC_BUDGET_MS',
    'APT_STATE_INFLIGHT_STALE_MS',
    'PATH',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  t.after(() => {
    try {
      configureStoreDbRuntime({ busyTimeoutMs: null, slowWriteLogMs: 0, onSlowWrite: null });
    } catch {
      // Ignore reset error
    }
    try {
      closeStoreDb();
    } catch {
      // Ignore close error
    }
    resetStorePerfCaches();
    resetTranscriptCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(root);
  });

  return { root, geminiDir, appDataDir, stateDir, brainDir };
}

function initGitRepo(dir, branchName = 'main') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', branchName], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function gitDateEnv(offsetSec = 0) {
  const iso = new Date(1700000000000 + offsetSec * 1000).toISOString();
  return { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso };
}

async function startMockLs(t, { getConvHandler = null } = {}) {
  let getConvCount = 0;
  let readProjectCount = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = String(req.url || '');
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (url.endsWith('/GetConversation')) {
        getConvCount += 1;
        if (typeof getConvHandler === 'function') {
          Promise.resolve(getConvHandler(body, res, getConvCount)).catch((err) => {
            if (!res.writableEnded) {
              res.statusCode = 500;
              res.end(JSON.stringify({ error: err?.message || 'err' }));
            }
          });
          return;
        }
        res.end(
          JSON.stringify({
            conversation: {
              id: body.conversationId,
              metadata: { projectId: 'proj-i48' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T00:00:00Z' },
            },
          }),
        );
        return;
      }
      if (url.endsWith('/ReadProject')) {
        readProjectCount += 1;
        res.end(JSON.stringify({ project: { id: body.id || 'proj-i48', name: 'Proj 48' } }));
        return;
      }
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => {
    try {
      server.closeAllConnections?.();
      server.close();
    } catch {
      // Ignore close error
    }
  });
  return {
    address: `127.0.0.1:${server.address().port}`,
    getCounts: () => ({ getConvCount, readProjectCount }),
    resetCounts: () => {
      getConvCount = 0;
      readProjectCount = 0;
    },
  };
}

test('Issue #48 Suite 1: inspectWorktreeGit single-command porcelain=v2, SHA memoization, tiered TTL, skipGitInspect, immediate cherry-pick detection, and global git concurrency semaphore', async (t) => {
  const { root } = makeIsolatedEnv(t, 'pt-i48-git-');
  const repoDir = join(root, 'repo');
  initGitRepo(repoDir, 'main');
  const wtRoot = join(root, 'wts');
  mkdirSync(wtRoot, { recursive: true });

  const wt1 = join(wtRoot, 'wt-1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-feat', wt1, 'main'], { cwd: repoDir });

  // Inject untracked .agents rules & memory files -> must remain clean (dirtyCount === 0)
  mkdirSync(join(wt1, '.agents', 'rules'), { recursive: true });
  mkdirSync(join(wt1, '.agents', 'memory'), { recursive: true });
  writeFileSync(join(wt1, '.agents', 'rules', 'worker-thread-context.md'), '# ctx\n', 'utf8');
  writeFileSync(join(wt1, '.agents', 'rules', 'project-memory.md'), '# mem\n', 'utf8');
  writeFileSync(join(wt1, '.agents', 'memory', 'topic.md'), '# topic\n', 'utf8');

  resetStorePerfCaches();
  const cleanInfo = await inspectWorktreeGit(wt1, { baseRef: 'main', repoRoot: repoDir });
  assert.equal(cleanInfo.exists, true);
  assert.equal(cleanInfo.branch, 'thread/thr-001-feat');
  assert.equal(cleanInfo.dirtyCount, 0);
  assert.equal(cleanInfo.aheadCount, 0);
  assert.equal(cleanInfo.merged, true);
  assert.match(cleanInfo.lastCommit, /init$/);

  // Verify detached HEAD normalizes branch to 'HEAD' under --porcelain=v2 --branch
  const wtDetached = join(wtRoot, 'wt-detached');
  execFileSync('git', ['worktree', 'add', '--detach', wtDetached, 'main'], { cwd: repoDir });
  const detachedInfo = await inspectWorktreeGit(wtDetached, { baseRef: 'main', repoRoot: repoDir });
  assert.equal(detachedInfo.branch, 'HEAD');

  // Add commit -> unmerged aheadCount=1
  writeFileSync(join(wt1, 'work.txt'), 'feature v1\n', 'utf8');
  execFileSync('git', ['add', 'work.txt'], { cwd: wt1 });
  execFileSync('git', ['commit', '-m', 'Add feature work'], { cwd: wt1, env: gitDateEnv(10) });
  const featSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt1, encoding: 'utf8' }).trim();

  // Default maxAgeMs=0 reflects external git commit immediately AND warms cache for TTL checks
  const unmerged = await inspectWorktreeGit(wt1, {
    baseRef: 'main',
    repoRoot: repoDir,
  });
  assert.equal(unmerged.aheadCount, 1);
  assert.equal(unmerged.merged, false);

  // Dirty file added while cached under maxAgeMs=25_000 -> hits TTL cache without re-spawning git
  writeFileSync(join(wt1, 'extra.txt'), 'dirty\n', 'utf8');
  const spawnsBeforeTtlHit = getStorePerfCounters().worktreeGitSpawns;
  const hitsBeforeTtlHit = getStorePerfCounters().worktreeGitCacheHits;
  const cachedHit = await inspectWorktreeGit(wt1, {
    baseRef: 'main',
    repoRoot: repoDir,
    maxAgeMs: 25_000,
  });
  assert.equal(getStorePerfCounters().worktreeGitSpawns, spawnsBeforeTtlHit);
  assert.equal(getStorePerfCounters().worktreeGitCacheHits, hitsBeforeTtlHit + 1);
  assert.equal(cachedHit.dirtyCount, 0);

  // invalidateWorktreeGitCache clears TTL cache immediately
  invalidateWorktreeGitCache(wt1);
  const dirtyAfterInv = await inspectWorktreeGit(wt1, {
    baseRef: 'main',
    repoRoot: repoDir,
    maxAgeMs: 25_000,
  });
  assert.equal(dirtyAfterInv.dirtyCount, 1);
  execFileSync('git', ['clean', '-fd', 'extra.txt'], { cwd: wt1 });

  // External git cherry-pick: default inspectWorktreeGit(maxAgeMs=0) MUST reflect merged immediately
  execFileSync('git', ['cherry-pick', featSha], { cwd: repoDir, env: gitDateEnv(20) });
  const immediateCherry = await inspectWorktreeGit(wt1, { baseRef: 'main', repoRoot: repoDir });
  assert.equal(immediateCherry.merged, true);
  assert.equal(immediateCherry.mergeMethod, 'cherry-pick');
  assert.equal(immediateCherry.aheadCount, 1);

  // Verify SHA-keyed memoization: when force=true / maxAgeMs=0 runs again with unchanged SHAs, only 1 git spawn (status) runs
  const spawnsBeforeShaMemo = getStorePerfCounters().worktreeGitSpawns;
  await inspectWorktreeGit(wt1, { baseRef: 'main', repoRoot: repoDir });
  const spawnsAfterShaMemo = getStorePerfCounters().worktreeGitSpawns;
  assert.equal(
    spawnsAfterShaMemo - spawnsBeforeShaMemo,
    1,
    'Unchanged baseSha/wtHeadSha must reuse LRU lastCommit & aheadMerged caches and run only 1 git status command',
  );

  // Verify resolveGitExecutable() Windows Git/cmd -> Git/mingw64/bin mapping
  if (process.platform === 'win32') {
    const fakeGitRoot = join(root, 'FakeGit');
    const cmdDir = join(fakeGitRoot, 'cmd');
    const mingwDir = join(fakeGitRoot, 'mingw64', 'bin');
    mkdirSync(cmdDir, { recursive: true });
    mkdirSync(mingwDir, { recursive: true });
    writeFileSync(join(cmdDir, 'git.exe'), '', 'utf8');
    writeFileSync(join(mingwDir, 'git.exe'), '', 'utf8');
    const origPath = process.env.PATH || '';
    process.env.PATH = `${cmdDir};${origPath}`;
    assert.equal(resolveGitExecutable(), join(mingwDir, 'git.exe'));
    process.env.PATH = origPath;
  }

  // Verify global git concurrency semaphore limits concurrent git spawns <= APT_GIT_MAX_CONCURRENCY
  process.env.APT_GIT_MAX_CONCURRENCY = '2';
  const spyBinDir = join(root, 'spy-git-bin');
  mkdirSync(spyBinDir, { recursive: true });
  const activeFile = join(root, 'git-active-count.txt');
  const peakFile = join(root, 'git-peak-count.txt');
  const realGitExe = resolveGitExecutable();
  const spyScript = join(spyBinDir, 'git-spy.mjs');
  writeFileSync(
    spyScript,
    `import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const activeFile = ${JSON.stringify(activeFile)};
const peakFile = ${JSON.stringify(peakFile)};
// Simple atomic counter via synchronous file read/write + 60ms delay
const bump = (delta) => {
  let cur = 0;
  try { cur = Number(readFileSync(activeFile, 'utf8')) || 0; } catch {}
  const next = Math.max(0, cur + delta);
  writeFileSync(activeFile, String(next), 'utf8');
  if (delta > 0) {
    let pk = 0;
    try { pk = Number(readFileSync(peakFile, 'utf8')) || 0; } catch {}
    if (next > pk) writeFileSync(peakFile, String(next), 'utf8');
  }
};
bump(1);
await new Promise((r) => setTimeout(r, 60));
try {
  const out = execFileSync(${JSON.stringify(realGitExe)}, process.argv.slice(2), { encoding: 'utf8' });
  process.stdout.write(out);
} finally {
  bump(-1);
}
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    writeFileSync(
      join(spyBinDir, 'git.cmd'),
      `@echo off\r\n"${process.execPath}" "${spyScript}" %*\r\n`,
      'utf8',
    );
  } else {
    const shSpy = join(spyBinDir, 'git');
    writeFileSync(shSpy, `#!/usr/bin/env sh\nexec "${process.execPath}" "${spyScript}" "$@"\n`, 'utf8');
    chmodSync(shSpy, 0o755);
  }
  const wt2 = join(wtRoot, 'wt-2');
  const wt3 = join(wtRoot, 'wt-3');
  const wt4 = join(wtRoot, 'wt-4');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002', wt2, 'main'], { cwd: repoDir });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-003', wt3, 'main'], { cwd: repoDir });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-004', wt4, 'main'], { cwd: repoDir });

  // Verify syncThreads skipGitInspect=true + transition refresh
  let liveState = 'RUN_STATE_RUNNING';
  const ls = await startMockLs(t, {
    getConvHandler: (body, res) => {
      res.end(
        JSON.stringify({
          conversation: {
            id: body.conversationId,
            metadata: { projectId: 'proj-i48' },
            state: { runState: liveState, updateTime: '2026-12-02T00:00:00Z' },
          },
        }),
      );
    },
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-i48';

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-i48',
    projectId: 'proj-i48',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] Repo48',
  };
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    localId: '#1',
    projectSeq: 1,
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-i48',
    coordinatorId: 'conv-coord-i48',
    conversationId: 'conv-w-i48-1',
    title: 'WT thread 1',
    worktreePath: wt2,
    branch: 'thread/thr-002',
    baseRef: 'main',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    git: { exists: true, branch: 'thread/thr-002', dirtyCount: 0, aheadCount: 0, merged: true, mergeMethod: '', lastCommit: '' },
    createdAt: '2026-12-02T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
  };
  saveRegistry(reg);

  resetStorePerfCaches();
  const beforeSkip = getStorePerfCounters().worktreeGitSpawns;
  await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-i48',
    skipGitInspect: true,
  });
  assert.equal(
    getStorePerfCounters().worktreeGitSpawns,
    beforeSkip,
    'skipGitInspect=true must skip git spawns while thread stays running',
  );

  // Transition RUNNING -> IDLE: must force maxAgeMs=0 git refresh once even with skipGitInspect=true
  writeFileSync(join(wt2, 'new-file.txt'), 'hello\n', 'utf8');
  liveState = 'RUN_STATE_IDLE';
  const snapTransition = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-i48',
    skipGitInspect: true,
  });
  assert.ok(
    getStorePerfCounters().worktreeGitSpawns > beforeSkip,
    'RUNNING -> IDLE transition must refresh git once even when skipGitInspect=true',
  );
  assert.equal(snapTransition.threads[0].git.dirtyCount, 1);

  // Now test concurrency cap with 4 concurrent inspectWorktreeGit calls under APT_GIT_MAX_CONCURRENCY=2
  resetStorePerfCaches();
  const prevPathForSpy = process.env.PATH || '';
  if (process.platform === 'win32') {
    const pList = [wt1, wt2, wt3, wt4].map((p) =>
      inspectWorktreeGit(p, { baseRef: 'main', repoRoot: repoDir, force: true }),
    );
    const results = await Promise.all(pList);
    assert.equal(results.filter((r) => r && r.exists).length, 4);
    const peakGit = getStorePerfCounters().maxConcurrentGitSpawns;
    assert.ok(peakGit >= 1 && peakGit <= 2, `Expected peak concurrent git <= 2, got ${peakGit}`);
  } else {
    process.env.PATH = `${spyBinDir}:${prevPathForSpy}`;
    await Promise.all(
      [wt1, wt2, wt3, wt4].map((p) =>
        inspectWorktreeGit(p, { baseRef: 'main', repoRoot: repoDir, force: true }),
      ),
    );
    process.env.PATH = prevPathForSpy;
    const peak = Number(readFileSync(peakFile, 'utf8')) || 0;
    assert.ok(peak >= 1 && peak <= 2, `Expected peak concurrent git <= 2, got ${peak}`);
    const peakGit = getStorePerfCounters().maxConcurrentGitSpawns;
    assert.ok(peakGit >= 1 && peakGit <= 2, `Expected peak concurrent git <= 2, got ${peakGit}`);
  }
});

test('Issue #48 & #42 Suite 2: /api/tasks?taskId=... fast scope + single-task SQL path (0 git/LS, 0 dbQueries delta with +100 archived threads, N+1 eliminated, fail-closed cross-project guards)', async (t) => {
  const { root } = makeIsolatedEnv(t, 'pt-i48-tasks-');
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  initGitRepo(repoA, 'main');
  initGitRepo(repoB, 'main');

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-i48-tasks';

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-coord-task-a',
    retiredCoordinatorIds: ['conv-coord-task-a-retired'],
    projectId: 'proj-task-a',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] A',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'conv-coord-task-b',
    projectId: 'proj-task-b',
    workspacePath: repoB,
    repoRoot: repoB,
    title: '[Coordinator] B',
  };
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    localId: '#1',
    projectSeq: 1,
    workspaceKey: keyA,
    workspacePath: repoA,
    repoRoot: repoA,
    projectId: 'proj-task-a',
    coordinatorId: 'conv-coord-task-a',
    conversationId: 'conv-w-a1',
    title: 'Active linked thread',
    taskPrompt: 'Prompt A1',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-12-02T00:01:00Z',
    updatedAt: '2026-12-02T00:01:00Z',
  };
  reg.threads['thr-002'] = {
    threadId: 'thr-002',
    localId: '#2',
    projectSeq: 2,
    workspaceKey: keyA,
    workspacePath: repoA,
    repoRoot: repoA,
    projectId: 'proj-task-a',
    coordinatorId: 'conv-coord-task-a',
    conversationId: 'conv-w-a2',
    title: 'Archived linked thread',
    taskPrompt: 'Prompt A2',
    runState: 'RUN_STATE_IDLE',
    archived: true,
    archivedAt: '2026-12-02T00:02:00Z',
    createdAt: '2026-12-02T00:02:00Z',
    updatedAt: '2026-12-02T00:02:00Z',
  };
  saveRegistry(reg);

  const taskA1 = (
    await manageTasks({
      action: 'create',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-task-a',
      title: 'Target Task A1',
      threadIds: ['thr-001', 'thr-002'],
    })
  ).task;
  const taskB1 = (
    await manageTasks({
      action: 'create',
      workspacePath: repoB,
      coordinatorId: 'conv-coord-task-b',
      title: 'Foreign Task B1',
    })
  ).task;

  // Verify queryThreadsByIds handles > 500 chunking cleanly
  const db = openStoreDb();
  const bigBatchIds = ['thr-001', 'thr-002', ...Array.from({ length: 600 }, (_, i) => `thr-missing-${i}`)];
  const queriedBatch = queryThreadsByIds(db, bigBatchIds, { includeTaskPrompt: false });
  assert.equal(queriedBatch.length, 2);
  assert.equal('taskPrompt' in queriedBatch[0], false);

  // Baseline listTasksForScope({ taskId }) with 0 LS / 0 git spawns
  resetStorePerfCaches();
  ls.resetCounts();
  const resBase = await listTasksForScope({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-task-a',
    taskId: taskA1.localId,
  });
  const perfBase = getStorePerfCounters();
  assert.equal(resBase.ok, true);
  assert.equal(resBase.total, 1);
  assert.equal(resBase.task.localId, 'tsk-001');
  assert.equal(resBase.task.threads.length, 2);
  assert.equal(resBase.task.threads.every((th) => !('taskPrompt' in th)), true);
  assert.equal(ls.getCounts().getConvCount, 0, 'Must perform 0 LS GetConversation calls');
  assert.equal(ls.getCounts().readProjectCount, 0, 'Must perform 0 LS ReadProject calls');
  assert.equal(perfBase.repoInfoGitSpawns, 0, 'Must spawn 0 git processes');
  assert.equal(perfBase.dbFullSnapshotReads, 0);

  resetDbPerfStats();
  const resAllBase = await listTasksForScope({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-task-a',
  });
  const allBasePerf = getDbPerfStats();
  assert.equal(resAllBase.total, 1);

  // Add 100 archived threads in Scope A (linked to a second task) and re-query taskId=tsk-001
  const taskA2 = (
    await manageTasks({
      action: 'create',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-task-a',
      title: 'Archive Heavy Task A2',
    })
  ).task;
  const heavyReg = loadRegistry({ bypassCache: true });
  for (let i = 10; i < 110; i += 1) {
    const tid = `thr-${String(i).padStart(3, '0')}`;
    const ts = new Date(Date.UTC(2026, 11, 2, 1, i % 60, 0)).toISOString();
    heavyReg.threads[tid] = {
      threadId: tid,
      localId: `#${i}`,
      projectSeq: i,
      workspaceKey: keyA,
      workspacePath: repoA,
      repoRoot: repoA,
      projectId: 'proj-task-a',
      coordinatorId: 'conv-coord-task-a',
      conversationId: `conv-w-arch-${i}`,
      title: `Archived ${tid}`,
      taskPrompt: 'P'.repeat(2000),
      runState: 'RUN_STATE_IDLE',
      archived: true,
      archivedAt: ts,
      taskId: taskA2.taskKey,
      taskLinkUpdatedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    };
    heavyReg.tasks[taskA2.taskKey].threadIds.push(tid);
    heavyReg.tasks[taskA2.taskKey].threadLinks[tid] = { state: 'linked', updatedAt: ts };
  }
  saveRegistry(heavyReg);

  resetStorePerfCaches();
  ls.resetCounts();
  const resAfter100 = await listTasksForScope({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-task-a',
    taskId: taskA1.localId,
  });
  const perfAfter100 = getStorePerfCounters();
  assert.equal(resAfter100.task.threads.length, 2);
  assert.equal(ls.getCounts().getConvCount, 0);
  assert.equal(perfAfter100.repoInfoGitSpawns, 0);
  assert.equal(perfAfter100.dbFullSnapshotReads, 0);
  assert.equal(
    perfAfter100.dbQueries,
    perfBase.dbQueries,
    `Adding 100 archived threads must cause 0 dbQueries delta (before=${perfBase.dbQueries}, after=${perfAfter100.dbQueries})`,
  );

  // Also verify full listTasksForScope (active + archived task) batches 100 archived linked threads via queryThreadsByIds (no N+1)
  resetDbPerfStats();
  const resAll = await listTasksForScope({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-task-a',
  });
  const allPerf = getDbPerfStats();
  assert.equal(resAll.total, 2);
  assert.ok(
    allPerf.queries - allBasePerf.queries <= 2,
    `Batched loadScopeTasksCtxFromDb must keep O(1) query delta across 102 linked threads (before=${allBasePerf.queries}, after=${allPerf.queries})`,
  );

  // Archive taskA2 so loadScopeTasksCtxFromDb exercises queryThreadsByIds batch instead of active-task join
  await manageTasks({
    action: 'archive',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-task-a',
    taskId: taskA2.localId,
  });
  resetDbPerfStats();
  const resAllWithArchived = await listTasksForScope({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-task-a',
    includeArchived: true,
    includeThreads: true,
  });
  const archBatchPerf = getDbPerfStats();
  const fetchedA2 = resAllWithArchived.tasks.find((t) => t.taskKey === taskA2.taskKey);
  assert.equal(fetchedA2?.threads?.length, 100);
  assert.ok(
    archBatchPerf.queries - allBasePerf.queries <= 2,
    `queryThreadsByIds batch must avoid N+1 across 100 archived-task links (before=${allBasePerf.queries}, after=${archBatchPerf.queries})`,
  );

  // Fail-closed cross-project / retired coordinator checks must remain intact
  await assert.rejects(
    () =>
      listTasksForScope({
        workspacePath: repoA,
        coordinatorId: 'conv-coord-task-b',
        taskId: taskA1.localId,
      }),
    /Cross-project access denied/i,
  );
  await assert.rejects(
    () =>
      listTasksForScope({
        workspacePath: repoA,
        coordinatorId: 'conv-coord-task-a',
        taskId: taskB1.taskKey,
      }),
    /Cross-project access denied/i,
  );
  await assert.rejects(
    () =>
      listTasksForScope({
        workspacePath: repoA,
        coordinatorId: 'conv-coord-task-a-retired',
        taskId: taskA1.localId,
      }),
    /retired/i,
  );
});

test('Issue #48 & #42 Suite 3: /api/state anti-avalanche placeholder, independent archived fingerprint, Sidecar short busy_timeout + non-blocking runInWriteTransactionAsync, and 20MB transcript streaming/model early-stop', async (t) => {
  const { root, geminiDir, appDataDir, stateDir, brainDir } = makeIsolatedEnv(t, 'pt-i48-s3-');
  const repoDir = join(root, 'repo-s3');
  initGitRepo(repoDir, 'main');
  const key = normalizeKey(repoDir);

  // 3A. Verify BUSY_TIMEOUT_MS stays 5000, configureStoreDbRuntime sets 750ms, and runInWriteTransactionAsync does NOT freeze event loop on SQLITE_BUSY
  assert.equal(BUSY_TIMEOUT_MS, 5000);
  configureStoreDbRuntime({ busyTimeoutMs: 750 });
  const db = openStoreDb(stateDir);
  assert.equal(Number(db.prepare('PRAGMA busy_timeout').get().timeout), 750);

  // Seed 20 archived + 1 active thread
  const seedThreads = {};
  for (let i = 1; i <= 21; i += 1) {
    const tid = `thr-${String(i).padStart(3, '0')}`;
    const archived = i > 1;
    seedThreads[tid] = {
      threadId: tid,
      localId: `#${i}`,
      projectSeq: i,
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      projectId: 'proj-s3',
      coordinatorId: 'conv-coord-s3',
      conversationId: `conv-w-s3-${i}`,
      title: `Thread ${tid}`,
      runState: archived ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING',
      archived,
      ...(archived ? { archivedAt: '2026-12-02T00:00:00Z' } : {}),
      createdAt: '2026-12-02T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
    };
  }
  writeRegistrySnapshotToDb(db, {
    version: 1,
    coordinators: {
      [key]: {
        key,
        conversationId: 'conv-coord-s3',
        projectId: 'proj-s3',
        workspacePath: repoDir,
        repoRoot: repoDir,
        title: '[Coordinator] S3',
      },
    },
    threads: seedThreads,
    tasks: {},
    decisions: {},
  });

  // Independent archived epoch + queryScopeArchivedFingerprintInDb
  resetStorePerfCaches();
  const warmSnap = buildCachedStateSnapshot({ workspacePath: repoDir, compact: true });
  const archEpoch1 = getDbArchivedEpoch(stateDir);
  const writeEpoch1 = getDbWriteEpoch(stateDir);
  const fp1 = queryScopeArchivedFingerprintInDb(openStoreDb(stateDir), key);
  assert.equal(warmSnap.archivedCount, 20);
  assert.equal(fp1.count, 20);

  // Active thread update increments writeEpoch, MUST NOT increment archivedEpoch
  updateThreadFieldsOptimistic(openStoreDb(stateDir), 'thr-001', { lastSummary: 'Active heartbeat' });
  assert.ok(getDbWriteEpoch(stateDir) > writeEpoch1);
  assert.equal(
    getDbArchivedEpoch(stateDir),
    archEpoch1,
    'Active thread heartbeat must NOT invalidate archivedEpochByKey',
  );
  resetDbPerfStats();
  const afterActiveSnap = buildCachedStateSnapshot({ workspacePath: repoDir, compact: true });
  assert.equal(afterActiveSnap.archivedDigest, warmSnap.archivedDigest);
  assert.equal(
    getDbArchivedEpoch(stateDir),
    archEpoch1,
    'archivedEpoch must remain stable across active thread heartbeats',
  );

  // Non-blocking runInWriteTransactionAsync under lock contention from rawConn
  const dbPath = join(stateDir, DB_FILENAME);
  const holder = openRawDatabase(dbPath);
  holder.exec('PRAGMA busy_timeout = 100; BEGIN IMMEDIATE;');
  let timerTicks = 0;
  const tickTimer = setInterval(() => {
    timerTicks += 1;
  }, 20);
  setTimeout(() => {
    try {
      holder.exec('COMMIT;');
      holder.close();
    } catch {
      // Ignore cleanup
    }
  }, 280);

  const txAsyncRes = await runInWriteTransactionAsync(
    openStoreDb(stateDir),
    (txDb) => {
      txDb
        .prepare("UPDATE threads SET last_summary = 'async-ok' WHERE thread_id = 'thr-001'")
        .run();
      return 'done';
    },
    { maxRetries: 6, retryDelaysMs: [30, 80, 160, 300, 500, 800] },
  );
  clearInterval(tickTimer);
  assert.equal(txAsyncRes, 'done');
  assert.ok(
    timerTicks >= 4,
    `Event loop must remain responsive during SQLITE_BUSY async retry (ticks=${timerTicks})`,
  );

  // 3B. 20MB transcript streaming + incremental append + model backward scan early-stop + cacheOnly
  const bigConvId = 'conv-big-20mb-test';
  const bigLogsDir = join(brainDir, bigConvId, '.system_generated', 'logs');
  mkdirSync(bigLogsDir, { recursive: true });
  const bigPath = join(bigLogsDir, 'transcript.jsonl');
  const baseMs = Date.parse('2026-12-02T01:00:00.000Z');
  const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

  // Cold cacheOnly on uncached big file MUST NOT read/scan file
  const pad4k = 'A'.repeat(4000);
  const chunks = [];
  chunks.push(
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      content: 'Start big run',
      created_at: iso(0),
    }),
  );
  chunks.push(
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 2000,
      output_tokens: 500,
      created_at: iso(20),
    }),
  );
  // Put ~5000 GENERIC lines (~20MB) after step 1, with a second PLANNER_RESPONSE ~400KB from EOF
  for (let i = 2; i < 4900; i += 1) {
    chunks.push(
      JSON.stringify({
        step_index: i,
        type: 'GENERIC',
        status: 'DONE',
        content: pad4k,
      }),
    );
  }
  chunks.push(
    JSON.stringify({
      step_index: 4900,
      type: 'PLANNER_RESPONSE',
      model: 'claude-sonnet-4-6',
      input_tokens: 2000,
      cache_read_tokens: 3000,
      output_tokens: 600,
      created_at: iso(55),
    }),
  );
  for (let i = 4901; i < 5005; i += 1) {
    chunks.push(
      JSON.stringify({
        step_index: i,
        type: 'GENERIC',
        status: 'DONE',
        content: pad4k,
      }),
    );
  }
  writeFileSync(bigPath, `${chunks.join('\n')}\n`, 'utf8');

  resetTranscriptCaches();
  const tCacheOnly0 = performance.now();
  const coldCacheOnlyModel = extractTranscriptModel(bigConvId, '', { cacheOnly: true });
  const cacheOnlyMs = performance.now() - tCacheOnly0;
  assert.deepEqual(coldCacheOnlyModel, { displayName: '', modelSlug: '' });
  assert.ok(cacheOnlyMs < 15, `cacheOnly must not scan 20MB file (took ${cacheOnlyMs.toFixed(1)}ms)`);

  // Model backward chunked scan finds claude-sonnet-4-6 outside 160KB tail without reading whole 20MB
  const backwardModel = extractTranscriptModel(bigConvId);
  assert.equal(backwardModel.modelSlug, 'claude-sonnet-4-6');

  // Full 20MB streaming parse + incremental append
  const usage1 = extractTranscriptUsage(bigConvId);
  assert.equal(usage1.totalTokens, 1000 + 2000 + 500 + 2000 + 3000 + 600);
  const dur1 = extractTranscriptDuration(bigConvId, { isRunning: false });
  assert.equal(dur1.totalMs, 55_000);

  // Append Turn 2 after 1 hour idle -> incremental tail parse updates fast
  appendFileSync(
    bigPath,
    [
      JSON.stringify({ step_index: 5005, type: 'USER_INPUT', content: 'Turn 2', created_at: iso(3655) }),
      JSON.stringify({
        step_index: 5006,
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-6',
        input_tokens: 500,
        cache_read_tokens: 1000,
        output_tokens: 200,
        created_at: iso(3670),
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const tInc0 = performance.now();
  const usage2 = extractTranscriptUsage(bigConvId);
  const dur2 = extractTranscriptDuration(bigConvId, { isRunning: false });
  const incMs = performance.now() - tInc0;
  assert.equal(usage2.totalTokens, usage1.totalTokens + 1700);
  assert.equal(dur2.totalMs, 55_000 + 15_000);
  assert.ok(incMs < 60, `Incremental append parse on 20MB file must be fast (took ${incMs.toFixed(1)}ms)`);

  // Also verify > 32MB cold file bounded head+tail protection (fast & non-blocking)
  const hugeConvId = 'conv-huge-33mb-test';
  const hugeLogsDir = join(brainDir, hugeConvId, '.system_generated', 'logs');
  mkdirSync(hugeLogsDir, { recursive: true });
  const hugePath = join(hugeLogsDir, 'transcript.jsonl');
  const hugeGenericLine = `${JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'H'.repeat(8000) })}\n`;
  const hugeBodyParts = [
    `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Huge start', created_at: iso(0) })}\n`,
  ];
  // ~33.2MB
  const repeatCount = Math.ceil((33.2 * 1024 * 1024) / hugeGenericLine.length);
  for (let i = 0; i < repeatCount; i += 1) {
    hugeBodyParts.push(hugeGenericLine);
  }
  hugeBodyParts.push(
    `${JSON.stringify({
      step_index: 9999,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 900,
      cache_read_tokens: 100,
      output_tokens: 50,
      created_at: iso(30),
    })}\n`,
  );
  writeFileSync(hugePath, hugeBodyParts.join(''), 'utf8');
  const tHuge0 = performance.now();
  const hugeUsage = extractTranscriptUsage(hugeConvId);
  const hugeDur = extractTranscriptDuration(hugeConvId, { isRunning: false });
  const hugeMs = performance.now() - tHuge0;
  assert.ok(hugeUsage && hugeUsage.totalTokens >= 1050);
  assert.ok(hugeDur && hugeDur.totalMs >= 30_000);
  assert.ok(hugeMs < 350, `Cold >32MB bounded head+tail protection must finish fast (took ${hugeMs.toFixed(1)}ms)`);

  // 3C. /api/state anti-avalanche background placeholder in real main.mjs child process
  let lsSlowMode = true;
  let lsWorkerGetCalls = 0;
  const mockLs = http.createServer((req, res) => {
    const chunksBody = [];
    req.on('data', (c) => chunksBody.push(c));
    req.on('end', () => {
      const url = String(req.url || '');
      let reqBody = {};
      try {
        reqBody = JSON.parse(Buffer.concat(chunksBody).toString('utf8') || '{}');
      } catch {
        reqBody = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (url === '/__fast') {
        lsSlowMode = false;
        res.end('{}');
        return;
      }
      if (url.endsWith('/GetConversation')) {
        const cid = String(reqBody.conversationId || '');
        if (cid === 'conv-coord-s3') {
          res.end(
            JSON.stringify({
              conversation: {
                id: cid,
                metadata: { projectId: 'proj-s3' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T00:00:00Z' },
              },
            }),
          );
          return;
        }
        lsWorkerGetCalls += 1;
        const delay = lsSlowMode ? 450 : 5;
        setTimeout(() => {
          if (!res.writableEnded) {
            res.end(
              JSON.stringify({
                conversation: {
                  id: cid || 'conv-w-s3-1',
                  metadata: { projectId: 'proj-s3' },
                  state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-02T00:00:00Z' },
                },
              }),
            );
          }
        }, delay).unref?.();
        return;
      }
      if (url.endsWith('/ReadProject')) {
        res.end(JSON.stringify({ project: { id: 'proj-s3', name: 'Proj S3' } }));
        return;
      }
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  t.after(() => {
    try {
      mockLs.closeAllConnections?.();
      mockLs.close();
    } catch {
      // Ignore
    }
  });
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;

  const sdkShim = join(root, 'sdk-shim-i48.mjs');
  writeFileSync(
    sdkShim,
    `export class Response { constructor(body, init = {}) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { globalThis.__PT_ROUTES = []; }
  page() {}
  api(path, handler, method) { globalThis.__PT_ROUTES.push({ path, handler, method }); }
  run() {}
}
`,
    'utf8',
  );
  const loaderShim = join(root, 'loader-i48.mjs');
  writeFileSync(
    loaderShim,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkShim)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );
  const driverPath = join(root, 'driver-i48.mjs');
  const mainUrl = pathToFileURL(join(WORKTREE_ROOT, 'sidecars/threads/main.mjs')).href;
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderShim)}).href);
await import(${JSON.stringify(mainUrl)});
const getState = globalThis.__PT_ROUTES.find((r) => r.path === '/api/state' && r.method === 'GET').handler;

const r1 = await getState({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'conv-coord-s3' });
// Immediately fire 2 consecutive polls while bg sync is still running (budget=100ms, stale=5000ms)
const t2 = Date.now();
const r2 = await getState({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'conv-coord-s3' });
const r2Ms = Date.now() - t2;
const t3 = Date.now();
const r3 = await getState({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'conv-coord-s3' });
const r3Ms = Date.now() - t3;

// Wait for bg sync (450ms) to finish + switch LS to fast
await new Promise((r) => setTimeout(r, 550));
await fetch(${JSON.stringify(`http://${lsAddr}/__fast`)}, { method: 'POST', body: '{}' });
const r4 = await getState({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'conv-coord-s3' });
process.stdout.write(JSON.stringify({ r1, r2, r2Ms, r3, r3Ms, r4 }));
`,
    'utf8',
  );

  const childRes = await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [driverPath], {
      cwd: WORKTREE_ROOT,
      env: buildTestChildEnv({
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddr,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-s3',
        PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
        APT_STATE_SYNC_BUDGET_MS: '100',
        APT_STATE_INFLIGHT_STALE_MS: '5000',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.once('exit', (code) => {
      if (code !== 0) rejectRun(new Error(`driver exited ${code}: ${err}`));
      else resolveRun({ out, err });
    });
  });

  const parsed = JSON.parse(childRes.out);
  assert.equal(parsed.r1.degraded, true);
  assert.equal(parsed.r2.degraded, true);
  assert.equal(parsed.r3.degraded, true);
  assert.ok(parsed.r2Ms < 60, `Poll during active bg sync must return cached immediately (${parsed.r2Ms}ms)`);
  assert.ok(parsed.r3Ms < 60, `Poll during active bg sync must return cached immediately (${parsed.r3Ms}ms)`);
  assert.equal(parsed.r4.degraded, undefined, 'After bg sync settles, next /api/state runs live sync');
  assert.equal(
    lsWorkerGetCalls,
    2,
    `Anti-avalanche placeholder must only run 1 slow sync + 1 post-settle sync (got lsWorkerGetCalls=${lsWorkerGetCalls})`,
  );
});

test('Issue #48 Review Fix Suite 4: resolveBaseBranchRef strict priority (Tag/SHA/remote ref vs advanced main), bgTask IDLE TTL preservation, cancelThread Git cache invalidation, and archived task single-query tasksDigest', async (t) => {
  const { root, brainDir } = makeIsolatedEnv(t, 'pt-i48-r4-');
  const repoDir = join(root, 'repo-r4');
  initGitRepo(repoDir, 'main');
  const c1Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  // Create annotated tag v1.0.0 and remote tracking ref refs/remotes/origin/release pointing to C1
  execFileSync('git', ['tag', '-a', 'v1.0.0', '-m', 'Release v1.0.0', c1Sha], {
    cwd: repoDir,
    env: gitDateEnv(5),
  });
  execFileSync('git', ['update-ref', 'refs/remotes/origin/release', c1Sha], { cwd: repoDir });

  // Create worktree branched from C1 / v1.0.0 with 1 unique commit F1, then fast-forward main to F1
  const wtTag = join(root, 'wt-tag');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-tag', wtTag, 'v1.0.0'], {
    cwd: repoDir,
  });
  writeFileSync(join(wtTag, 'tag-feat.txt'), 'from tag base\n', 'utf8');
  execFileSync('git', ['add', 'tag-feat.txt'], { cwd: wtTag });
  execFileSync('git', ['commit', '-m', 'Feature on top of tag'], {
    cwd: wtTag,
    env: gitDateEnv(10),
  });
  execFileSync('git', ['merge', '--ff-only', 'thread/thr-tag'], { cwd: repoDir });

  // P1-1: baseRef = annotated tag / commit SHA / origin/release / refs/remotes/origin/release MUST NOT slide to advanced main
  for (const refCandidate of ['v1.0.0', c1Sha, 'origin/release', 'refs/remotes/origin/release']) {
    resetStorePerfCaches();
    const res = await inspectWorktreeGit(wtTag, {
      baseRef: refCandidate,
      defaultBranch: 'main',
      repoRoot: repoDir,
    });
    assert.equal(res.exists, true);
    assert.equal(
      res.aheadCount,
      1,
      `baseRef=${refCandidate} must compare against C1 (aheadCount=1), not advanced main`,
    );
    assert.equal(
      res.merged,
      false,
      `baseRef=${refCandidate} must report merged=false when only advanced main merged the commit`,
    );
  }

  // Verify origin/release resolves via pure FS (0 rev-parse git spawn; only 1 git status when wt+pair SHAs are warm)
  const spawnsBeforeRemoteWarm = getStorePerfCounters().worktreeGitSpawns;
  await inspectWorktreeGit(wtTag, {
    baseRef: 'origin/release',
    defaultBranch: 'main',
    repoRoot: repoDir,
  });
  assert.equal(
    getStorePerfCounters().worktreeGitSpawns - spawnsBeforeRemoteWarm,
    1,
    'origin/release must hit pure FS refs/remotes/origin/release with 0 extra rev-parse git spawns',
  );

  // Verify genuinely missing baseRef cleanly degrades to lower-priority defaultBranch (main)
  const missingFallback = await inspectWorktreeGit(wtTag, {
    baseRef: 'nonexistent-deleted-branch',
    defaultBranch: 'main',
    repoRoot: repoDir,
  });
  assert.equal(missingFallback.aheadCount, 0);
  assert.equal(missingFallback.merged, true);

  // Setup LS & coordinator for P2-1, P2-2, P2-3
  const ls = await startMockLs(t, {
    getConvHandler: (body, res) => {
      res.end(
        JSON.stringify({
          conversation: {
            id: body.conversationId,
            metadata: { projectId: 'proj-i48' },
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T00:00:00Z' },
          },
        }),
      );
    },
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-r4';

  const coordConvId = 'conv-coord-r4';
  const key = normalizeKey(repoDir);

  const bgConvId = 'conv-w-bg-r4';
  const bgLogsDir = join(brainDir, bgConvId, '.system_generated', 'logs');
  mkdirSync(bgLogsDir, { recursive: true });
  const bgTranscript = join(bgLogsDir, 'transcript.jsonl');
  const nowIso = new Date().toISOString();
  writeFileSync(
    bgTranscript,
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: 'Run long bg task',
        created_at: nowIso,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${bgConvId}/task-1\n`,
        created_at: nowIso,
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const reg = loadRegistry({ bypassCache: true });
  reg.coordinators[key] = {
    ...(reg.coordinators[key] || {}),
    key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-i48',
    conversationId: coordConvId,
    defaultBranch: 'main',
    title: '[Coordinator] Repo R4',
  };
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    localId: '#1',
    projectSeq: 1,
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-i48',
    coordinatorId: coordConvId,
    conversationId: bgConvId,
    title: 'BG IDLE thread',
    worktreePath: wtTag,
    branch: 'thread/thr-tag',
    baseRef: 'origin/release',
    runState: 'RUN_STATE_IDLE',
    hasPendingBgTask: true,
    archived: false,
    git: {
      exists: true,
      branch: 'thread/thr-tag',
      dirtyCount: 0,
      aheadCount: 1,
      merged: false,
      mergeMethod: '',
      lastCommit: '',
    },
    createdAt: '2026-12-02T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
  };
  saveRegistry(reg);

  // P2-1: Warm cache once via regular syncThreads (IDLE + active bg task)
  const snapBgWarm = await syncThreads({ workspacePath: repoDir, coordinatorId: coordConvId });
  assert.equal(snapBgWarm.threads[0].runState, 'RUN_STATE_IDLE');
  assert.equal(snapBgWarm.threads[0].hasPendingBgTask, true);

  // Dirty wtTag externally while bg task is STILL running (runState=IDLE, liveAct.hasPendingBgTask=true)
  writeFileSync(join(wtTag, 'bg-dirty.txt'), 'still running\n', 'utf8');
  const spawnsBeforeBgPoll = getStorePerfCounters().worktreeGitSpawns;
  const hitsBeforeBgPoll = getStorePerfCounters().worktreeGitCacheHits;
  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConvId, skipGitInspect: true });
  assert.equal(
    getStorePerfCounters().worktreeGitSpawns,
    spawnsBeforeBgPoll,
    'IDLE thread with live hasPendingBgTask=true must NOT trigger justTransitionedToIdle git bypass on skipGitInspect',
  );
  const snapBgCached = await syncThreads({ workspacePath: repoDir, coordinatorId: coordConvId });
  assert.equal(
    getStorePerfCounters().worktreeGitSpawns,
    spawnsBeforeBgPoll,
    'IDLE thread with live hasPendingBgTask=true must reuse 6s git TTL cache on regular syncThreads',
  );
  assert.ok(
    getStorePerfCounters().worktreeGitCacheHits > hitsBeforeBgPoll,
    'IDLE thread with live hasPendingBgTask=true must record git cache hit within 6s TTL',
  );
  assert.equal(snapBgCached.threads[0].git.dirtyCount, 0);

  // Complete background task -> now hasPendingBgTask transitions true -> false while IDLE -> must refresh once
  const doneIso = new Date().toISOString();
  appendFileSync(
    bgTranscript,
    `${JSON.stringify({
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${doneIso} sender=${bgConvId}/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task id "${bgConvId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      created_at: doneIso,
    })}\n`,
    'utf8',
  );
  const snapBgDone = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    skipGitInspect: true,
  });
  assert.ok(
    getStorePerfCounters().worktreeGitSpawns > spawnsBeforeBgPoll,
    'Background task completion on IDLE thread must force one-shot git refresh',
  );
  assert.equal(snapBgDone.threads[0].git.dirtyCount, 1);

  // P2-2: cancelThread must invalidate worktreeGitCache immediately
  await inspectWorktreeGit(wtTag, {
    baseRef: 'origin/release',
    defaultBranch: 'main',
    repoRoot: repoDir,
    maxAgeMs: 25_000,
  });
  writeFileSync(join(wtTag, 'cancel-dirty.txt'), 'after edit before cancel\n', 'utf8');
  await cancelThread(
    {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
    },
    {
      cancelCascadeInvocation: async () => ({ ok: true }),
      getConversation: async () => ({
        conversation: { state: { runState: 'RUN_STATE_IDLE' } },
      }),
    },
  );
  const afterCancelGit = await inspectWorktreeGit(wtTag, {
    baseRef: 'origin/release',
    defaultBranch: 'main',
    repoRoot: repoDir,
    maxAgeMs: 25_000,
  });
  assert.equal(
    afterCancelGit.dirtyCount,
    2,
    'cancelThread() must invalidate worktreeGitCache so 25s TTL cache does not serve stale dirtyCount',
  );

  // P2-3: listTasksForScope({ taskId }) for an archived task must compute tasksDigest with active slot = 0
  const archTask = (
    await manageTasks({
      action: 'create',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      title: 'To Archive Task',
    })
  ).task;
  await manageTasks({
    action: 'archive',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId: archTask.localId,
  });
  const archSingle = await listTasksForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId: archTask.localId,
  });
  assert.equal(archSingle.task.status, 'archived');
  assert.equal(archSingle.archivedTasksCount, 1);
  assert.match(
    archSingle.tasksDigest,
    /^0:1:/,
    `Archived task single-query tasksDigest must not count archived item in active slot (got ${archSingle.tasksDigest})`,
  );
});
