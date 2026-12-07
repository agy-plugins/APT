import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  DB_FILENAME,
  openRawDatabase,
  readRegistrySnapshotFromDb,
  runInWriteTransaction,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  addDecision,
  buildBoardDecisions,
  dispatchThread,
  inspectWorktreeGit,
  isArchivableWorktreeThread,
  listArchivableWorktreeThreads,
  loadRegistry,
  markThreadRead,
  normalizeKey,
  rebindCoordinator,
  requestBatchArchiveWorktreesToCoordinator,
  resolveDecision,
  saveRegistry,
  syncThreads,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(import.meta.dirname, '..');

function createTempEnv(t, prefix = 'pt-batch-arch-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  resetLsEndpointCache();

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function startMockLsServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      let parsed = {};
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        parsed = {};
      }
      requests.push({ method: req.method, url: req.url, body: parsed });
      handler(req, res, parsed, requests);
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = address;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-batch-arch-test';
      resetLsEndpointCache();
      t.after(() => new Promise((r) => server.close(r)));
      resolveListen({ address, requests });
    });
  });
}

function initGitRepo(dir, initialBranch = 'dev') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', initialBranch], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

function createFakeAgentApi(dir, { exitCode = 0, stderrText = '', delayMs = 0 } = {}) {
  const captureFile = join(dir, 'agentapi-capture.json');
  const countFile = join(dir, 'agentapi-calls.log');
  const runnerScript = join(dir, 'fake-agentapi.mjs');
  writeFileSync(
    runnerScript,
    [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      `const capturePath = ${JSON.stringify(captureFile)};`,
      `const countPath = ${JSON.stringify(countFile)};`,
      `const delay = ${Math.max(0, Number(delayMs) || 0)};`,
      'const finish = () => {',
      '  const rec = { argv: process.argv.slice(2), env: { projectId: process.env.ANTIGRAVITY_PROJECT_ID || "" } };',
      '  writeFileSync(capturePath, JSON.stringify(rec, null, 2), "utf8");',
      '  appendFileSync(countPath, JSON.stringify(rec) + "\\n", "utf8");',
      stderrText ? `  process.stderr.write(${JSON.stringify(stderrText)});` : '',
      `  process.exit(${Number(exitCode) || 0});`,
      '};',
      'if (delay > 0) setTimeout(finish, delay); else finish();',
    ].join('\n'),
    'utf8',
  );

  let exePath;
  if (process.platform === 'win32') {
    exePath = join(dir, 'agentapi.cmd');
    writeFileSync(
      exePath,
      `@echo off\r\n"${process.execPath}" "${runnerScript}" %*\r\n`,
      'utf8',
    );
  } else {
    exePath = join(dir, 'agentapi');
    writeFileSync(
      exePath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${runnerScript}" "$@"\n`,
      'utf8',
    );
    chmodSync(exePath, 0o755);
  }

  return { exePath, captureFile, countFile };
}

function extractFunctionSource(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `${fnName} must exist in sidecars/threads/app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Could not find body brace for ${fnName}`);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Could not find closing brace for ${fnName}`);
}

test('isArchivableWorktreeThread & listArchivableWorktreeThreads enforce strict clean+merged+idle boundaries and align with buildBoardDecisions', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-arch-rules-');
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  initGitRepo(repoA, 'dev');
  initGitRepo(repoB, 'dev');
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const threads = [
    // Valid 1: regular merge completed (aheadCount=0, merged=true, dirtyCount=0, idle)
    {
      threadId: 'pt-aaaa1111-thr-001',
      projectSeq: 1,
      localId: 'thr-001',
      workspaceKey: keyA,
      title: '常规合入完成线程',
      branch: 'thread/thr-001-merged',
      worktreePath: join(tempRoot, 'wt-001'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
    },
    // Valid 2: cherry-pick completed while waiting for user review (idle LS state)
    {
      threadId: 'pt-aaaa1111-thr-002',
      projectSeq: 2,
      localId: 'thr-002',
      workspaceKey: keyA,
      title: 'Cherry-pick 合入线程',
      branch: 'thread/thr-002-cherry',
      worktreePath: join(tempRoot, 'wt-002'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'waiting',
      git: { exists: true, aheadCount: 2, dirtyCount: 0, merged: true, mergeMethod: 'cherry-pick' },
    },
    // Excluded: newly created active empty worktree while running
    {
      threadId: 'pt-aaaa1111-thr-003',
      projectSeq: 3,
      localId: 'thr-003',
      workspaceKey: keyA,
      title: '刚新建尚未有提交的活跃空 Worktree',
      branch: 'thread/thr-003-new-running',
      worktreePath: join(tempRoot, 'wt-003'),
      archived: false,
      runState: 'RUN_STATE_RUNNING',
      bucket: 'working',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
    },
    // Excluded: pending background task
    {
      threadId: 'pt-aaaa1111-thr-004',
      projectSeq: 4,
      localId: 'thr-004',
      workspaceKey: keyA,
      title: '后台任务运行中线程',
      worktreePath: join(tempRoot, 'wt-004'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      hasPendingBgTask: true,
      bucket: 'working',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
    },
    // Excluded: dirty worktree even if aheadCount === 0 and merged === true
    {
      threadId: 'pt-aaaa1111-thr-005',
      projectSeq: 5,
      localId: 'thr-005',
      workspaceKey: keyA,
      title: '有未提交改动的脏目录',
      worktreePath: join(tempRoot, 'wt-005'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: { exists: true, aheadCount: 0, dirtyCount: 1, merged: true, mergeMethod: '' },
    },
    // Excluded: unmerged commits ahead
    {
      threadId: 'pt-aaaa1111-thr-006',
      projectSeq: 6,
      localId: 'thr-006',
      workspaceKey: keyA,
      title: '有未合入提交的线程',
      worktreePath: join(tempRoot, 'wt-006'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: { exists: true, aheadCount: 1, dirtyCount: 0, merged: false, mergeMethod: '' },
    },
    // Excluded: read-only thread (no worktreePath)
    {
      threadId: 'pt-aaaa1111-thr-007',
      projectSeq: 7,
      localId: 'thr-007',
      workspaceKey: keyA,
      title: '只读排查线程',
      worktreePath: '',
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: null,
    },
    // Excluded: already archived
    {
      threadId: 'pt-aaaa1111-thr-008',
      projectSeq: 8,
      localId: 'thr-008',
      workspaceKey: keyA,
      title: '已归档线程',
      worktreePath: join(tempRoot, 'wt-008'),
      archived: true,
      runState: 'RUN_STATE_IDLE',
      bucket: 'archived',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
    },
    // Excluded: missing worktree directory (git.exists === false)
    {
      threadId: 'pt-aaaa1111-thr-009',
      projectSeq: 9,
      localId: 'thr-009',
      workspaceKey: keyA,
      title: '目录缺失线程',
      worktreePath: join(tempRoot, 'wt-009'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: { exists: false, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
    },
    // Excluded: unknown/uninitialized runState
    {
      threadId: 'pt-aaaa1111-thr-010',
      projectSeq: 10,
      localId: 'thr-010',
      workspaceKey: keyA,
      title: '状态未明线程',
      worktreePath: join(tempRoot, 'wt-010'),
      archived: false,
      runState: 'RUN_STATE_UNSPECIFIED',
      bucket: 'idle',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
    },
    // Excluded: merged === false when aheadCount === 0 (e.g. base branch unresolved)
    {
      threadId: 'pt-aaaa1111-thr-011',
      projectSeq: 11,
      localId: 'thr-011',
      workspaceKey: keyA,
      title: '无法判定已合入的线程',
      worktreePath: join(tempRoot, 'wt-011'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: false, mergeMethod: '' },
    },
    // Other project thread
    {
      threadId: 'pt-bbbb2222-thr-001',
      projectSeq: 1,
      localId: 'thr-001',
      workspaceKey: keyB,
      title: 'Project B 可归档线程',
      worktreePath: join(tempRoot, 'wt-b-001'),
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
    },
  ];

  assert.equal(isArchivableWorktreeThread(threads[0]), true);
  assert.equal(isArchivableWorktreeThread(threads[1]), true);
  for (let i = 2; i <= 10; i++) {
    assert.equal(
      isArchivableWorktreeThread(threads[i]),
      false,
      `threads[${i}] (${threads[i].title}) must NOT be archivable`,
    );
  }

  const listA = listArchivableWorktreeThreads({ workspacePath: repoA }, threads);
  assert.deepEqual(
    listA.map((x) => x.threadId),
    ['pt-aaaa1111-thr-001', 'pt-aaaa1111-thr-002'],
  );

  // Must align with buildBoardDecisions worktree_archive_ready cards (and NOT emit archive_ready for dirty thr-005!)
  const boardDecs = buildBoardDecisions({ workspacePath: repoA }, threads, { locale: 'zh-CN' });
  const archiveReadyIds = boardDecs
    .filter((d) => d.autoKind === 'worktree_archive_ready')
    .map((d) => d.threadId)
    .sort();
  assert.deepEqual(archiveReadyIds, ['pt-aaaa1111-thr-001', 'pt-aaaa1111-thr-002']);

  // Wildcard & empty scope fail closed
  assert.deepEqual(listArchivableWorktreeThreads({ workspaceKey: '*' }, threads), []);
  assert.deepEqual(listArchivableWorktreeThreads({}, threads), []);

  // Real Git repo verification: clean merged vs dirty vs unmerged vs cherry-pick
  const wtCleanMerged = join(tempRoot, 'real-wt-merged');
  const wtDirtyReal = join(tempRoot, 'real-wt-dirty');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-020-merged', wtCleanMerged, 'dev'], {
    cwd: repoA,
  });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-021-dirty', wtDirtyReal, 'dev'], {
    cwd: repoA,
  });
  writeFileSync(join(wtCleanMerged, 'feat.txt'), 'ok\n', 'utf8');
  execFileSync('git', ['add', 'feat.txt'], { cwd: wtCleanMerged });
  execFileSync('git', ['commit', '-m', 'feat merged'], { cwd: wtCleanMerged });
  execFileSync('git', ['merge', '--ff-only', 'thread/thr-020-merged'], { cwd: repoA });

  writeFileSync(join(wtDirtyReal, 'dirty.txt'), 'uncommitted\n', 'utf8');

  const gitMerged = await inspectWorktreeGit(wtCleanMerged, { baseRef: 'dev', repoRoot: repoA });
  const gitDirty = await inspectWorktreeGit(wtDirtyReal, { baseRef: 'dev', repoRoot: repoA });
  assert.equal(
    isArchivableWorktreeThread({
      threadId: 'real-merged',
      worktreePath: wtCleanMerged,
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: gitMerged,
    }),
    true,
  );
  assert.equal(
    isArchivableWorktreeThread({
      threadId: 'real-dirty',
      worktreePath: wtDirtyReal,
      archived: false,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      git: gitDirty,
    }),
    false,
  );
});

test('requestBatchArchiveWorktreesToCoordinator enforces fail-closed isolation, live re-check intersection, deduplication, and sends localized [BOARD_ACTION]', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-batch-coord-');
  const { exePath, captureFile, countFile } = createFakeAgentApi(tempRoot, { delayMs: 500 });
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  const repoUnbound = join(tempRoot, 'repo-unbound');
  initGitRepo(repoA, 'dev');
  initGitRepo(repoB, 'dev');
  initGitRepo(repoUnbound, 'dev');

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const wtA1 = join(tempRoot, 'wt-a1');
  const wtA2 = join(tempRoot, 'wt-a2');
  const wtA3 = join(tempRoot, 'wt-a3-turns-dirty');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-alpha', wtA1, 'dev'], { cwd: repoA });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002-beta', wtA2, 'dev'], { cwd: repoA });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-003-dirty-race', wtA3, 'dev'], {
    cwd: repoA,
  });

  writeFileSync(join(wtA1, 'a1.txt'), 'a1\n', 'utf8');
  execFileSync('git', ['add', 'a1.txt'], { cwd: wtA1 });
  execFileSync('git', ['commit', '-m', 'a1 work'], { cwd: wtA1 });
  execFileSync('git', ['merge', '--ff-only', 'thread/thr-001-alpha'], { cwd: repoA });

  writeFileSync(join(wtA2, 'a2.txt'), 'a2\n', 'utf8');
  execFileSync('git', ['add', 'a2.txt'], { cwd: wtA2 });
  execFileSync('git', ['commit', '-m', 'a2 cherry'], { cwd: wtA2 });
  const a2Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtA2, encoding: 'utf8' }).trim();
  execFileSync('git', ['cherry-pick', a2Sha], { cwd: repoA });

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-active-a',
    retiredCoordinatorIds: ['coord-retired-a'],
    workspacePath: repoA,
    repoRoot: repoA,
    projectId: 'proj-a',
    defaultBranch: 'dev',
    title: '[Coordinator] Project A',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-active-b',
    workspacePath: repoB,
    repoRoot: repoB,
    projectId: 'proj-b',
    defaultBranch: 'dev',
    title: '[Coordinator] Project B',
  };
  reg.threads['pt-aaaa1111-thr-001'] = {
    threadId: 'pt-aaaa1111-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-a1',
    coordinatorId: 'coord-active-a',
    workspaceKey: keyA,
    workspacePath: repoA,
    repoRoot: repoA,
    worktreePath: wtA1,
    branch: 'thread/thr-001-alpha',
    baseRef: 'dev',
    title: 'Alpha Clean Merged',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
  };
  reg.threads['pt-aaaa1111-thr-002'] = {
    threadId: 'pt-aaaa1111-thr-002',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: 'conv-a2',
    coordinatorId: 'coord-active-a',
    workspaceKey: keyA,
    workspacePath: repoA,
    repoRoot: repoA,
    worktreePath: wtA2,
    branch: 'thread/thr-002-beta',
    baseRef: 'dev',
    title: 'Beta Cherry Picked',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 1, dirtyCount: 0, merged: true, mergeMethod: 'cherry-pick' },
  };
  // Pretend cached snapshot said wtA3 was clean, then disk turns dirty right before confirmation!
  reg.threads['pt-aaaa1111-thr-003'] = {
    threadId: 'pt-aaaa1111-thr-003',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: 'conv-a3',
    coordinatorId: 'coord-active-a',
    workspaceKey: keyA,
    workspacePath: repoA,
    repoRoot: repoA,
    worktreePath: wtA3,
    branch: 'thread/thr-003-dirty-race',
    baseRef: 'dev',
    title: 'Gamma Turns Dirty On Disk',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
  };
  reg.threads['pt-bbbb2222-thr-001'] = {
    threadId: 'pt-bbbb2222-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-b1',
    coordinatorId: 'coord-active-b',
    workspaceKey: keyB,
    workspacePath: repoB,
    repoRoot: repoB,
    worktreePath: join(tempRoot, 'wt-b1'),
    branch: 'thread/thr-001-cross',
    baseRef: 'dev',
    title: 'Cross Project Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
  };
  saveRegistry(reg);

  // Write dirty file into wtA3 to simulate race after board poll
  writeFileSync(join(wtA3, 'race-dirty.txt'), 'dirty!\n', 'utf8');

  // 1. Fail-closed rejections: empty scope, wildcard '*', retired coordinator, mismatched coordinator/project, unbound repo
  await assert.rejects(() => requestBatchArchiveWorktreesToCoordinator({}), /scope is required/i);
  await assert.rejects(
    () => requestBatchArchiveWorktreesToCoordinator({ workspaceKey: '*' }),
    /scope is required/i,
  );
  await assert.rejects(
    () =>
      requestBatchArchiveWorktreesToCoordinator({
        workspacePath: repoA,
        coordinatorId: 'coord-retired-a',
      }),
    /retired/i,
  );
  await assert.rejects(
    () =>
      requestBatchArchiveWorktreesToCoordinator({
        workspacePath: repoA,
        coordinatorId: 'coord-active-b',
      }),
    /Cross-project access denied/i,
  );
  await assert.rejects(
    () =>
      requestBatchArchiveWorktreesToCoordinator({
        workspacePath: repoA,
        projectId: 'proj-b',
      }),
    /Cross-project access denied/i,
  );
  await assert.rejects(
    () =>
      requestBatchArchiveWorktreesToCoordinator({
        workspacePath: repoUnbound,
      }),
    /No active Coordinator/i,
  );
  assert.equal(existsSync(captureFile), false, 'failed validations must never send to Coordinator');

  // 2. Empty intersection (only dirty thr-003 or cross-project thread or empty []) -> graceful count: 0
  const emptyRes = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoA,
    threadIds: ['pt-aaaa1111-thr-003', 'pt-bbbb2222-thr-001'],
    locale: 'zh-CN',
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.action, 'coordinator_archive_worktrees');
  assert.equal(emptyRes.count, 0);
  assert.match(emptyRes.error, /没有可安全归档/);
  assert.equal(existsSync(captureFile), false);

  // 3. Concurrent double-click + intersection filtering (includes dirty thr-003 and cross-project pt-bbbb2222-thr-001 -> only thr-001 & thr-002 survive)
  const p1 = requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoA,
    conversationId: 'conv-a1', // even when triggered while viewing a same-project worker thread
    threadIds: [
      'pt-aaaa1111-thr-001',
      'pt-aaaa1111-thr-002',
      'pt-aaaa1111-thr-003',
      'pt-bbbb2222-thr-001',
    ],
    locale: 'zh-CN',
  });
  await new Promise((r) => setTimeout(r, 120));
  const p2 = requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoA,
    threadIds: ['pt-aaaa1111-thr-001', 'pt-aaaa1111-thr-002'],
    locale: 'zh-CN',
  });
  const [res1, res2] = await Promise.all([p1, p2]);

  assert.equal(res1.ok, true);
  assert.equal(res1.action, 'coordinator_archive_worktrees');
  assert.equal(res1.coordinatorId, 'coord-active-a');
  assert.equal(res1.count, 2);
  assert.deepEqual(res1.displayIds, ['thr-001', 'thr-002']);

  assert.equal(res2.ok, false);
  assert.equal(res2.deduplicated, true);
  assert.equal(res2.inProgress, true);

  // 4. Immediate sequential duplicate within cooldown is also deduplicated
  const resDup = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoA,
    threadIds: ['pt-aaaa1111-thr-001', 'pt-aaaa1111-thr-002'],
    locale: 'zh-CN',
  });
  assert.equal(resDup.ok, false);
  assert.equal(resDup.deduplicated, true);
  assert.equal(resDup.reason, 'recently_requested');

  const logLines = readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(logLines.length, 1, 'agentapi send-message must only execute once');

  const captured = JSON.parse(readFileSync(captureFile, 'utf8'));
  assert.equal(captured.env.projectId, 'proj-a');
  const argvJoined = captured.argv.join(' ');
  assert.match(argvJoined, /coord-active-a/);
  assert.match(argvJoined, /\[BOARD_ACTION\]/);
  assert.match(argvJoined, /thr-001/);
  assert.match(argvJoined, /thr-002/);
  assert.match(argvJoined, /thread\/thr-001-alpha/);
  assert.match(argvJoined, /thread\/thr-002-beta/);
  assert.match(argvJoined, /archive_thread\(.*removeWorktree:\s*true.*deleteBranch:\s*true/);
  assert.doesNotMatch(argvJoined, /pt-aaaa1111-/);
  assert.doesNotMatch(argvJoined, /pt-bbbb2222-/);
  assert.doesNotMatch(argvJoined, /Gamma Turns Dirty On Disk/);
  assert.equal(argvJoined.includes('\u00B7'), false);

  // 5. Verify en & zh-TW localized [BOARD_ACTION] delivery on repoB (isolated scope)
  const wtB1 = join(tempRoot, 'wt-b1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-cross', wtB1, 'dev'], { cwd: repoB });
  const resEnB = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoB,
    locale: 'en',
  });
  assert.equal(resEnB.ok, true);
  assert.equal(resEnB.coordinatorId, 'coord-active-b');
  assert.equal(resEnB.count, 1);
  const capEn = JSON.parse(readFileSync(captureFile, 'utf8')).argv.join(' ');
  assert.match(capEn, /\[BOARD_ACTION\]/);
  assert.match(capEn, /Verified Archivable Worktrees \(1\)/);
  assert.equal(capEn.includes('\u00B7'), false);
});

test('Sidecar route /api/archive_ready_worktrees exposes batch_archive_worktrees capability, rev 10, and action=coordinator_archive_worktrees', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-main-batch-arch-');
  const { exePath } = createFakeAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const repoDir = join(tempRoot, 'repo-sidecar');
  initGitRepo(repoDir, 'dev');
  const wtSidecar = join(tempRoot, 'wt-sc-1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-ready', wtSidecar, 'dev'], {
    cwd: repoDir,
  });
  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-sc-batch',
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-sc-batch',
    defaultBranch: 'dev',
    title: '[Coordinator] Sidecar Batch',
  };
  reg.threads['pt-scba-thr-001'] = {
    threadId: 'pt-scba-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-sc-1',
    coordinatorId: 'coord-sc-batch',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtSidecar,
    branch: 'thread/thr-001-ready',
    baseRef: 'dev',
    title: 'Sidecar Ready Worktree',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
  };
  saveRegistry(reg);

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method }); globalThis.__PT_ROUTES = this.routes; }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(tempRoot, 'loader.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`,
    'utf8',
  );
  const driverPath = join(tempRoot, 'driver.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const postRoute = routes.find((r) => r.path === '/api/archive_ready_worktrees' && r.method === 'POST');
const getRoute = routes.find((r) => r.path === '/api/archive_ready_worktrees_get' && r.method === 'GET');
const resOk = await postRoute.handler({
  workspace: ${JSON.stringify(repoDir)},
  threadIds: ['pt-scba-thr-001'],
  locale: 'en',
});
const resErr = await getRoute.handler({});
process.stdout.write(JSON.stringify({ hasPost: Boolean(postRoute), hasGet: Boolean(getRoute), resOk, resErr }));
process.exit(0);
`,
    'utf8',
  );

  const { stdout } = await execFileAsync(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(),
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.hasPost, true);
  assert.equal(parsed.hasGet, true);
  assert.equal(parsed.resOk.ok, true);
  assert.equal(parsed.resOk.action, 'coordinator_archive_worktrees');
  assert.equal(parsed.resOk.count, 1);
  assert.deepEqual(parsed.resOk.displayIds, ['thr-001']);
  assert.equal(parsed.resOk.serverInfo.apiRevision, 27);
  assert.equal(parsed.resOk.serverInfo.capabilities.includes('batch_archive_worktrees'), true);

  assert.equal(parsed.resErr.ok, false);
  assert.equal(parsed.resErr.action, 'coordinator_archive_worktrees');
  assert.equal(parsed.resErr.count, 0);
  assert.match(parsed.resErr.error, /scope is required/i);
  assert.equal(parsed.resErr.serverInfo.apiRevision, 27);
});

test('Frontend UI renders header batch-archive button (ready/empty/no-coord/capability-gated), #pt-modal preview, write-safe POST, 3-locale I18N, zero U+00B7, and strict LF', async () => {
  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
  const htmlSource = readFileSync(join(REPO_ROOT, 'sidecars/threads/index.html'), 'utf8');
  const cssSource = readFileSync(join(REPO_ROOT, 'sidecars/threads/theme.css'), 'utf8');
  const storeMjs = readFileSync(join(REPO_ROOT, 'lib/store.mjs'), 'utf8');

  // Static checks
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*27\s*;/);
  assert.match(mainMjs, /['"]batch_archive_worktrees['"]/);
  assert.match(mainMjs, /registerDualApi\(['"]\/api\/archive_ready_worktrees['"]/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*27\s*;/);
  assert.match(appJs, /function\s+supportsBatchArchiveWorktrees\s*\(/);
  assert.match(appJs, /serverCapabilities\.has\(['"]batch_archive_worktrees['"]\)/);
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/archive_ready_worktrees['"][\s\S]*?timeoutMs:\s*0[\s\S]*?allowGetFallback:\s*false[\s\S]*?expectServerInfo:\s*true/,
  );
  assert.match(appJs, /!res\?\.ok\s*\|\|\s*res\.action\s*!==\s*['"]coordinator_archive_worktrees['"]/);
  assert.match(appJs, /batchArchiveCapable:\s*supportsBatchArchiveWorktrees\(\)/);
  assert.match(
    appJs,
    /archivableWorktreeSig:\s*getArchivableWorktreeThreads\(data\.threads\s*\|\|\s*\[\],\s*data\)/,
  );
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  assert.match(htmlSource, /id="pt-modal-batch-list"/);
  assert.match(cssSource, /\.o2-batch-archive-btn\s*\{/);
  assert.match(cssSource, /\.o2-batch-archive-btn\.has-ready:not\(:disabled\)\s*\{/);
  assert.match(cssSource, /\.pt-modal-batch-list\s*\{/);
  assert.match(cssSource, /:root\[data-theme="light"\]\s+\.o2-batch-archive-btn\s*\{/);
  assert.match(cssSource, /@media\s*\(max-width:\s*320px\)/);

  for (const [name, src] of [
    ['lib/store.mjs', storeMjs],
    ['sidecars/threads/main.mjs', mainMjs],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/index.html', htmlSource],
    ['sidecars/threads/theme.css', cssSource],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${name} must never contain U+00B7`);
  }
  for (const rel of [
    'lib/store.mjs',
    'sidecars/threads/main.mjs',
    'tests/batch-archive-worktrees.test.mjs',
  ]) {
    const raw = readFileSync(join(REPO_ROOT, rel));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
  }

  // Runtime VM harness
  const i18nStart = appJs.indexOf('const I18N = {');
  let depth = 0;
  let inBrace = false;
  let i18nEnd = -1;
  for (let i = i18nStart; i < appJs.length; i++) {
    if (appJs[i] === '{') {
      depth++;
      inBrace = true;
    } else if (appJs[i] === '}') {
      depth--;
      if (inBrace && depth === 0) {
        i18nEnd = i + 1;
        break;
      }
    }
  }
  const i18nCode = appJs.slice(i18nStart, i18nEnd);
  const fnNames = [
    'supportsBatchArchiveWorktrees',
    'resolveThreadDisplayId',
    'isArchivableWorktreeThread',
    'getArchivableWorktreeThreads',
    'renderBatchArchiveModalListHtml',
    'renderO2ThreadsSection',
    'resetExtraModalBoxes',
    'syncModalConfirmButton',
    'closePtModal',
    'openBatchArchiveWorktreesModal',
    'submitBatchArchiveWorktrees',
  ];
  const fns = fnNames.map((n) => extractFunctionSource(appJs, n)).join('\n');

  const modalEls = {
    elModalRebindBox: { hidden: false },
    elModalBatchList: { hidden: true, innerHTML: '' },
    elModalTitle: { textContent: '' },
    elModalClose: { title: '', disabled: false },
    elModalCancel: { textContent: '', disabled: false, focus() {} },
    elModalThread: { textContent: '' },
    elModalWtInfo: { innerHTML: '' },
    elModalWarn: { hidden: false, textContent: '' },
    elModalRemoveRow: { hidden: false },
    elModalBranchRow: { hidden: false },
    elModalForceRow: { hidden: false },
    elModalForceWt: { checked: false },
    elModalErr: { hidden: false, textContent: '' },
    elModalConfirm: { textContent: '', className: '', disabled: false, focus() {} },
    elModalBackdrop: { hidden: true },
  };
  const postCalls = [];
  const toasts = [];
  const boardRefreshes = [];
  let nextPostResponse = {
    ok: true,
    action: 'coordinator_archive_worktrees',
    count: 2,
    threadIds: ['pt-1-thr-001', 'pt-1-thr-002'],
    displayIds: ['thr-001', 'thr-002'],
  };

  const vmCtx = {
    console,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    Error,
    ...modalEls,
  };
  vm.runInNewContext(
    `
    ${i18nCode};
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const ICONS = { branch: '<svg></svg>' };
    let serverCapabilities = new Set(['batch_archive_worktrees']);
    let lastSnap = {
      scopeKey: '/repo',
      coordinator: { conversationId: 'coord-1' },
      threads: [],
    };
    let cachedThreads = [];
    let activeModalCtx = null;
    let sortMode = 'priority';
    let lastBoardKey = 'prev-key';
    const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
    const renderO2ThreadCard = (th) => '<div class="o2-th">' + esc(th.title) + '</div>';
    const flashToast = (msg, tone, ms) => postToasts.push({ msg, tone, ms });
    const postToasts = [];
    const syncHostConversationScope = async () => {};
    const buildScopePayload = (extra = {}) => ({ workspace: '/repo', ...extra });
    const refreshBoard = async (force) => { boardRefreshes.push(Boolean(force)); };
    const postApi = async (postPath, getPath, payload, opts) => {
      postCalls.push({ postPath, getPath, payload, opts });
      return nextPostResponse;
    };
    ${fns}
    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      setLastSnap: (s) => { lastSnap = s; cachedThreads = s?.threads || []; },
      getLastBoardKey: () => lastBoardKey,
      setLastBoardKey: (k) => { lastBoardKey = k; },
      getActiveModalCtx: () => activeModalCtx,
      isArchivableWorktreeThread,
      getArchivableWorktreeThreads,
      renderO2ThreadsSection,
      openBatchArchiveWorktreesModal,
      submitBatchArchiveWorktrees,
      postToasts,
    };
    `,
    Object.assign(vmCtx, { postCalls, boardRefreshes, nextPostResponse }),
  );
  // Keep reference to postCalls / nextPostResponse
  const api = vmCtx.api;

  // Verify 3-locale I18N completeness and zero middle dot
  const batchI18nKeys = [
    'batchArchiveBtnCount',
    'batchArchiveBtnEmpty',
    'batchArchiveReadyTip',
    'batchArchiveEmptyTip',
    'batchArchiveNoCoordTip',
    'batchArchiveUnsupportedTip',
    'batchArchiveUnsupportedErr',
    'batchArchiveModalTitle',
    'batchArchiveModalHeadline',
    'batchArchiveModalSafePill',
    'batchArchiveModalNotice',
    'batchArchiveModalConfirm',
    'batchArchiveModalWorking',
    'batchArchiveSentToast',
    'batchArchiveErrToast',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of batchI18nKeys) {
      assert.ok(api.I18N[loc][k] !== undefined, `Missing ${loc}.${k}`);
      const val =
        typeof api.I18N[loc][k] === 'function'
          ? api.I18N[loc][k](2, 'thr-001, thr-002')
          : api.I18N[loc][k];
      assert.equal(String(val).includes('\u00B7'), false, `${loc}.${k} must not contain U+00B7`);
    }
  }

  const readyThread1 = {
    threadId: 'pt-1-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    title: 'Merged Feature',
    branch: 'thread/thr-001-feat',
    worktreePath: '/wt/1',
    archived: false,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    git: { exists: true, dirtyCount: 0, aheadCount: 0, merged: true, mergeMethod: '' },
  };
  const readyThread2 = {
    threadId: 'pt-1-thr-002',
    projectSeq: 2,
    localId: 'thr-002',
    title: 'Cherry-pick Fix',
    branch: 'thread/thr-002-fix',
    worktreePath: '/wt/2',
    archived: false,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    git: { exists: true, dirtyCount: 0, aheadCount: 1, merged: true, mergeMethod: 'cherry-pick' },
  };
  const dirtyThread3 = {
    threadId: 'pt-1-thr-003',
    projectSeq: 3,
    localId: 'thr-003',
    title: 'Dirty Draft',
    branch: 'thread/thr-003-dirty',
    worktreePath: '/wt/3',
    archived: false,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    git: { exists: true, dirtyCount: 2, aheadCount: 0, merged: true, mergeMethod: '' },
  };

  // 1. K > 0 in zh-CN, en, zh-TW -> enabled with count & thr-NNN tooltip
  api.setLastSnap({
    scopeKey: '/repo',
    coordinator: { conversationId: 'coord-1' },
    threads: [readyThread1, readyThread2, dirtyThread3],
  });
  for (const [loc, expectedBtn] of [
    ['zh-CN', '一键归档 (2)'],
    ['en', 'Archive Ready (2)'],
    ['zh-TW', '一鍵歸檔 (2)'],
  ]) {
    api.setLocale(loc);
    const html = api.renderO2ThreadsSection([], [], [readyThread1, readyThread2, dirtyThread3], [
      readyThread1,
      readyThread2,
      dirtyThread3,
    ]);
    assert.match(html, /id="btn-batch-archive-worktrees"/);
    assert.ok(html.includes(expectedBtn), `${loc} button must include "${expectedBtn}"`);
    assert.match(html, /class="o2-batch-archive-btn has-ready"/);
    assert.match(html, /thr-001, thr-002/);
    assert.doesNotMatch(html, /id="btn-batch-archive-worktrees"[^>]*disabled/);
  }

  // 2. K === 0 -> disabled with clear tooltip
  api.setLocale('zh-CN');
  const htmlEmpty = api.renderO2ThreadsSection([], [], [dirtyThread3], [dirtyThread3]);
  assert.match(htmlEmpty, /id="btn-batch-archive-worktrees"[^>]*disabled/);
  assert.ok(htmlEmpty.includes(api.I18N['zh-CN'].batchArchiveEmptyTip));

  // 3. No coordinator bound -> disabled with bind coordinator tip
  const htmlNoCoord = api.renderO2ThreadsSection([], [], [readyThread1], [readyThread1], null, {
    hasCoordinator: false,
    batchArchiveCapable: true,
  });
  assert.match(htmlNoCoord, /id="btn-batch-archive-worktrees"[^>]*disabled/);
  assert.ok(htmlNoCoord.includes(api.I18N['zh-CN'].batchArchiveNoCoordTip));

  // 4. Missing capability -> disabled with reload tip & modal blocked
  api.setCapabilities([]);
  const htmlNoCap = api.renderO2ThreadsSection([], [], [readyThread1], [readyThread1]);
  assert.match(htmlNoCap, /id="btn-batch-archive-worktrees"[^>]*disabled/);
  assert.ok(htmlNoCap.includes(api.I18N['zh-CN'].batchArchiveUnsupportedTip));
  assert.equal(api.openBatchArchiveWorktreesModal(), false);
  assert.equal(api.postToasts[api.postToasts.length - 1].tone, 'warn');

  // 5. Open #pt-modal preview and confirm -> strict write-safe postApi & toast
  api.setCapabilities(['batch_archive_worktrees']);
  const opened = api.openBatchArchiveWorktreesModal();
  assert.equal(opened, true);
  assert.equal(modalEls.elModalBackdrop.hidden, false);
  assert.equal(modalEls.elModalBatchList.hidden, false);
  assert.match(modalEls.elModalBatchList.innerHTML, /thr-001/);
  assert.match(modalEls.elModalBatchList.innerHTML, /thr-002/);
  assert.doesNotMatch(modalEls.elModalBatchList.innerHTML, /thr-003/);
  assert.equal(modalEls.elModalRemoveRow.hidden, true);
  assert.equal(modalEls.elModalBranchRow.hidden, true);
  assert.equal(modalEls.elModalForceRow.hidden, true);
  assert.equal(modalEls.elModalConfirm.textContent, '确认交由总控归档 (2)');

  const submitRes = await api.submitBatchArchiveWorktrees(api.getActiveModalCtx());
  assert.equal(submitRes.ok, true);
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].postPath, '/api/archive_ready_worktrees');
  assert.equal(postCalls[0].opts.timeoutMs, 0);
  assert.equal(postCalls[0].opts.allowGetFallback, false);
  assert.equal(postCalls[0].opts.expectServerInfo, true);
  assert.deepEqual(postCalls[0].payload.threadIds, ['pt-1-thr-001', 'pt-1-thr-002']);
  assert.equal(modalEls.elModalBackdrop.hidden, true);
  assert.equal(api.getLastBoardKey(), '');
  assert.equal(boardRefreshes.length, 1);
  assert.equal(api.postToasts[api.postToasts.length - 1].tone, 'ok');
  assert.match(api.postToasts[api.postToasts.length - 1].msg, /2/);

  // 6. Reject wrong res.action cleanly
  vmCtx.nextPostResponse = { ok: true, action: 'wrong_action', count: 2 };
  api.openBatchArchiveWorktreesModal();
  await assert.rejects(
    () => api.submitBatchArchiveWorktrees(api.getActiveModalCtx()),
    /批量归档请求失败/,
  );

  // 7. Graceful count=0 rejection triggers board refresh
  vmCtx.nextPostResponse = {
    ok: false,
    action: 'coordinator_archive_worktrees',
    count: 0,
    error: '当前没有可安全归档的干净已合入 Worktree。',
  };
  await assert.rejects(
    () => api.submitBatchArchiveWorktrees(api.getActiveModalCtx()),
    /没有可安全归档/,
  );
  assert.equal(boardRefreshes.length, 2);

  // 8. P1-1 Frontend alignment: exclude canceledAt, waitingReason=confirm, needsUserAction, watchdog.stalled, merged=false+cherry-pick, and explicit pending decisions (while keeping auto hints)
  const blockedVariants = [
    { ...readyThread1, threadId: 'pt-1-thr-cxl', localId: 'thr-010', canceledAt: '2026-11-29T00:00:00.000Z' },
    { ...readyThread1, threadId: 'pt-1-thr-cfm', localId: 'thr-011', bucket: 'waiting', waitingReason: 'confirm' },
    { ...readyThread1, threadId: 'pt-1-thr-nua', localId: 'thr-012', needsUserAction: true },
    { ...readyThread1, threadId: 'pt-1-thr-stl', localId: 'thr-013', watchdog: { stalled: true } },
    {
      ...readyThread1,
      threadId: 'pt-1-thr-cp-false',
      localId: 'thr-014',
      git: { exists: true, dirtyCount: 0, aheadCount: 1, merged: false, mergeMethod: 'cherry-pick' },
    },
    { ...readyThread1, threadId: 'pt-1-thr-dec', localId: 'thr-015' },
  ];
  for (let i = 0; i < 5; i++) {
    assert.equal(api.isArchivableWorktreeThread(blockedVariants[i]), false);
  }
  const snapWithMixedDecisions = {
    scopeKey: '/repo',
    coordinator: { conversationId: 'coord-1' },
    threads: [readyThread1, ...blockedVariants],
    decisions: [
      { id: 'dec-001', source: 'explicit', status: 'pending', threadId: 'pt-1-thr-dec' },
      { id: 'auto:worktree_archive_ready:pt-1-thr-001', source: 'auto', status: 'pending', threadId: 'pt-1-thr-001' },
    ],
  };
  const filteredUiList = api.getArchivableWorktreeThreads(snapWithMixedDecisions.threads, snapWithMixedDecisions);
  assert.deepEqual(filteredUiList.map((x) => x.threadId), ['pt-1-thr-001']);
  const htmlAligned = api.renderO2ThreadsSection([], [], snapWithMixedDecisions.threads, snapWithMixedDecisions.threads, null, {
    snap: snapWithMixedDecisions,
  });
  assert.ok(htmlAligned.includes('一键归档 (1)'));
});

test('P0-1, P1-1 & P2-1 regressions: live Mock LS GetConversation unwrap & fail-closed, dispatchThread fallback runState, explicit/watchdog/guard boundaries, and mid-verification coordinator rebind guard', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-review-p0p1p2-');
  const { exePath, captureFile, countFile } = createFakeAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const repoDir = join(tempRoot, 'repo-review');
  initGitRepo(repoDir, 'dev');
  const key = normalizeKey(repoDir);

  const wtReady = join(tempRoot, 'wt-rev-1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-ready', wtReady, 'dev'], {
    cwd: repoDir,
  });
  writeFileSync(join(wtReady, 'ok.txt'), 'ok\n', 'utf8');
  execFileSync('git', ['add', 'ok.txt'], { cwd: wtReady });
  execFileSync('git', ['commit', '-m', 'ok'], { cwd: wtReady });
  execFileSync('git', ['merge', '--ff-only', 'thread/thr-001-ready'], { cwd: repoDir });

  // Mock LS state controller
  let lsMode = 'running'; // 'running' | 'archived' | 'error500' | 'empty_obj' | 'idle' | 'rebind_during_probe'
  let rebindTriggered = false;
  const mockLs = await startMockLsServer(t, (req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
      res.end(
        JSON.stringify({
          clientModelConfigs: [
            {
              label: 'Gemini 4 Hydrogen (XHigh)',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
              modelId: 'gemini-4-hydrogen-xhigh',
              quotaInfo: { remainingFraction: 0.9 },
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      if (body.model && body.model !== 'pro') {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: `invalid model: ${body.model}` }));
        return;
      }
      // Return RUN_STATE_IDLE intentionally on empty-prompt fallback creation to test P1-1 fix
      res.end(
        JSON.stringify({
          conversation: {
            id: 'conv-new-fallback',
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
      );
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/UpdateConversation') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      if (lsMode === 'error500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'internal error' }));
        return;
      }
      if (lsMode === 'empty_obj') {
        res.end(JSON.stringify({ conversation: { id: body.conversationId } }));
        return;
      }
      if (lsMode === 'rebind_during_probe') {
        if (!rebindTriggered) {
          rebindTriggered = true;
          const r = loadRegistry();
          const c = r.coordinators[key];
          c.retiredCoordinatorIds = [...(c.retiredCoordinatorIds || []), c.conversationId];
          c.conversationId = 'coord-new-after-rebind';
          saveRegistry(r);
        }
        res.end(
          JSON.stringify({
            conversation: {
              id: body.conversationId,
              state: { runState: 'RUN_STATE_IDLE' },
              annotations: { archived: false },
            },
          }),
        );
        return;
      }
      if (lsMode === 'archived') {
        res.end(
          JSON.stringify({
            conversation: {
              id: body.conversationId,
              state: { runState: 'RUN_STATE_IDLE' },
              annotations: { archived: true },
            },
          }),
        );
        return;
      }
      if (lsMode === 'idle') {
        res.end(
          JSON.stringify({
            conversation: {
              id: body.conversationId,
              state: { runState: 'RUN_STATE_IDLE' },
              annotations: { archived: false },
            },
          }),
        );
        return;
      }
      // default 'running'
      res.end(
        JSON.stringify({
          conversation: {
            id: body.conversationId,
            state: { runState: 'RUN_STATE_RUNNING' },
            annotations: { archived: false },
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  resetModelConfigCache();

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-rev-old',
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-rev',
    defaultBranch: 'dev',
    title: '[Coordinator] Review Repo',
  };
  reg.threads['pt-rev-thr-001'] = {
    threadId: 'pt-rev-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-rev-worker-1',
    coordinatorId: 'coord-rev-old',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtReady,
    branch: 'thread/thr-001-ready',
    baseRef: 'dev',
    title: 'Ready Subject',
    runState: 'RUN_STATE_IDLE', // stale cache says IDLE
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
  };
  saveRegistry(reg);

  // P0-1a: Mock LS returns wrapped { conversation: { state: { runState: 'RUN_STATE_RUNNING' } } } -> MUST intercept!
  lsMode = 'running';
  const resRunning = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    threadIds: ['pt-rev-thr-001'],
  });
  assert.equal(resRunning.ok, false);
  assert.equal(resRunning.count, 0);

  // P0-1b: Mock LS returns wrapped { conversation: { annotations: { archived: true } } } -> MUST intercept!
  lsMode = 'archived';
  const resArchived = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    threadIds: ['pt-rev-thr-001'],
  });
  assert.equal(resArchived.ok, false);
  assert.equal(resArchived.count, 0);

  // P0-1c: Mock LS returns HTTP 500 or missing state.runState -> MUST fail-closed (never trust stale IDLE)!
  lsMode = 'error500';
  const resErr500 = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    threadIds: ['pt-rev-thr-001'],
  });
  assert.equal(resErr500.ok, false);
  assert.equal(resErr500.count, 0);

  lsMode = 'empty_obj';
  const resEmptyObj = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    threadIds: ['pt-rev-thr-001'],
  });
  assert.equal(resEmptyObj.ok, false);
  assert.equal(resEmptyObj.count, 0);
  assert.equal(existsSync(captureFile), false, 'P0-1 blocks must never call agentapi');

  // P1-1a: dispatchThread with usedCascadePromptFallback=true + createWorktree=true MUST persist RUN_STATE_RUNNING
  const dispatchedFallback = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-rev-old',
    title: 'Fallback Empty Worktree',
    taskPrompt: 'Implement feature safely.',
    createWorktree: true,
    model: 'gemini-4-hydrogen-xhigh',
  });
  assert.equal(dispatchedFallback.runState, 'RUN_STATE_RUNNING');
  assert.equal(isArchivableWorktreeThread(dispatchedFallback), false);
  assert.equal(
    mockLs.requests.some(
      (r) => r.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
    ),
    true,
    'fallback dispatch must invoke SendUserCascadeMessage',
  );
  assert.ok(
    mockLs.requests.filter((r) => r.url === '/product.v1.ConversationService/GetConversation')
      .length >= 4,
    'GetConversation must have been hit for all P0-1 checks',
  );

  // P1-1b: Backend boundaries: canceledAt, waitingReason=confirm, needsUserAction, merged=false+cherry-pick, explicit pending decision, watchdog stalled
  const baseIdleRec = { ...loadRegistry().threads['pt-rev-thr-001'] };
  assert.equal(
    isArchivableWorktreeThread({ ...baseIdleRec, canceledAt: '2026-11-29T01:00:00.000Z' }),
    false,
  );
  assert.equal(isArchivableWorktreeThread({ ...baseIdleRec, waitingReason: 'confirm' }), false);
  assert.equal(isArchivableWorktreeThread({ ...baseIdleRec, needsUserAction: true }), false);
  assert.equal(
    isArchivableWorktreeThread({
      ...baseIdleRec,
      git: { exists: true, aheadCount: 1, dirtyCount: 0, merged: false, mergeMethod: 'cherry-pick' },
    }),
    false,
  );
  assert.equal(
    buildBoardDecisions({ workspacePath: repoDir }, [{ ...baseIdleRec, waitingReason: 'confirm' }]).length,
    0,
  );

  // Watchdog stalled excludes thread in listArchivableWorktreeThreads
  const nowWdMs = Date.now();
  const regWd = loadRegistry();
  regWd.watchdogState = {
    [key]: {
      threads: {
        'pt-rev-thr-001': {
          state: 'stalled',
          stalled: true,
          stalledSinceAt: new Date(nowWdMs - 5000).toISOString(),
          updatedAt: new Date(nowWdMs - 5000).toISOString(),
        },
      },
    },
  };
  saveRegistry(regWd);
  assert.deepEqual(listArchivableWorktreeThreads({ workspacePath: repoDir }), []);
  const regWdClear = loadRegistry();
  regWdClear.watchdogState[key].threads['pt-rev-thr-001'] = {
    state: 'cleared',
    stalled: false,
    clearedAt: new Date(nowWdMs + 1000).toISOString(),
    updatedAt: new Date(nowWdMs + 1000).toISOString(),
  };
  saveRegistry(regWdClear);

  // Explicit pending decision excludes thread in listArchivableWorktreeThreads; resolving restores it
  const dec = addDecision({
    workspacePath: repoDir,
    coordinatorId: 'coord-rev-old',
    threadId: 'pt-rev-thr-001',
    title: 'Hold before archiving',
  });
  assert.deepEqual(listArchivableWorktreeThreads({ workspacePath: repoDir }), []);
  resolveDecision({ decisionId: dec.id, optionId: dec.options[0].id });
  assert.deepEqual(
    listArchivableWorktreeThreads({ workspacePath: repoDir }).map((x) => x.threadId),
    ['pt-rev-thr-001'],
  );

  // P2-1: Coordinator rebind / retirement during async refreshArchivableCandidateState window MUST reject before agentapi send!
  lsMode = 'rebind_during_probe';
  await assert.rejects(
    () =>
      requestBatchArchiveWorktreesToCoordinator({
        workspacePath: repoDir,
        coordinatorId: 'coord-rev-old',
        threadIds: ['pt-rev-thr-001'],
      }),
    /retired|changed during verification/i,
  );
  assert.equal(existsSync(captureFile), false, 'P2-1 rebind guard must prevent sending to retired coordinator');

  // Finally: healthy LS IDLE against new active coordinator succeeds cleanly
  lsMode = 'idle';
  const okAfterRebind = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'coord-new-after-rebind',
    threadIds: ['pt-rev-thr-001'],
    locale: 'zh-CN',
  });
  assert.equal(okAfterRebind.ok, true);
  assert.equal(okAfterRebind.coordinatorId, 'coord-new-after-rebind');
  assert.equal(okAfterRebind.count, 1);
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1);
});

test('thr-166 final review regressions: acknowledgedStepIndex clears needsUserAction across frontend & backend, latestReg merges concurrent cancel/archive/delete during probe, and slow LS timeout fails closed', async (t) => {
  const { tempRoot, appDataDir, stateDir } = createTempEnv(t, 'pt-final-rev-');
  const { exePath, captureFile } = createFakeAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const repoDir = join(tempRoot, 'repo-fin');
  initGitRepo(repoDir, 'dev');
  const key = normalizeKey(repoDir);

  function addMergedCleanWorktree(wtName, branchName, fileName) {
    const wtPath = join(tempRoot, wtName);
    execFileSync('git', ['worktree', 'add', '-b', branchName, wtPath, 'dev'], {
      cwd: repoDir,
    });
    writeFileSync(join(wtPath, fileName), `${fileName}\n`, 'utf8');
    execFileSync('git', ['add', fileName], { cwd: wtPath });
    execFileSync('git', ['commit', '-m', `add ${fileName}`], { cwd: wtPath });
    execFileSync('git', ['merge', '--ff-only', branchName], { cwd: repoDir });
    return wtPath;
  }

  const wtAck = addMergedCleanWorktree('wt-fin-ack', 'thread/thr-001-ack', 'done.txt');
  const wtCxl = addMergedCleanWorktree('wt-fin-cxl', 'thread/thr-002-cxl', 'cxl.txt');
  const wtArch = addMergedCleanWorktree('wt-fin-arch', 'thread/thr-003-arch', 'arch.txt');
  const wtDel = addMergedCleanWorktree('wt-fin-del', 'thread/thr-004-del', 'del.txt');
  const wtKeep = addMergedCleanWorktree('wt-fin-keep', 'thread/thr-005-keep', 'keep.txt');

  // Prepare real transcript whose final PLANNER_RESPONSE summary ends with a question mark/confirmation phrase
  const workerConvId = 'conv_final_review_worker_001';
  const transcriptDir = join(appDataDir, 'brain', workerConvId, '.system_generated', 'logs');
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(
    join(transcriptDir, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: 'Implement and verify' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        tool_calls: [],
        content: '所有变更已完成并通过测试，请确认是否现在归档？',
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  resetTranscriptCaches();
  t.after(() => {
    resetTranscriptCaches();
  });

  // Extract frontend VM helpers from sidecars/threads/app.js for frontend/backend consistency assertions
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  const uiVmCtx = { Array, Set, String, Number, Boolean };
  vm.runInNewContext(
    `
    let lastSnap = null;
    let cachedThreads = [];
    ${extractFunctionSource(appJs, 'isArchivableWorktreeThread')}
    ${extractFunctionSource(appJs, 'getArchivableWorktreeThreads')}
    this.uiApi = { isArchivableWorktreeThread, getArchivableWorktreeThreads };
    `,
    uiVmCtx,
  );
  const { getArchivableWorktreeThreads: uiGetArchivable } = uiVmCtx.uiApi;

  const slowTimers = new Set();
  t.after(() => {
    for (const id of slowTimers) clearTimeout(id);
    slowTimers.clear();
  });

  // Mode: 'idle' | 'timeout_slow' | 'concurrent_mutations_during_probe'
  let lsMode = 'idle';
  let probeHookFired = false;
  await startMockLsServer(t, (req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url !== '/product.v1.ConversationService/GetConversation') {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    if (lsMode === 'timeout_slow') {
      const timer = setTimeout(() => {
        slowTimers.delete(timer);
        if (!res.writableEnded && !res.destroyed && res.socket && !res.socket.destroyed) {
          res.end(
            JSON.stringify({
              conversation: {
                id: body.conversationId,
                state: { runState: 'RUN_STATE_IDLE' },
                annotations: { archived: false },
              },
            }),
          );
        }
      }, 1850);
      slowTimers.add(timer);
      req.on('close', () => {
        clearTimeout(timer);
        slowTimers.delete(timer);
      });
      return;
    }

    if (!probeHookFired && lsMode === 'concurrent_mutations_during_probe') {
      probeHookFired = true;
      const rawDb = openRawDatabase(join(stateDir, DB_FILENAME));
      try {
        runInWriteTransaction(rawDb, (txDb) => {
          const r = readRegistrySnapshotFromDb(txDb);
          if (r.threads?.['pt-fin-thr-002']) {
            r.threads['pt-fin-thr-002'].canceledAt = '2026-11-29T12:00:00.000Z';
          }
          if (r.threads?.['pt-fin-thr-003']) {
            r.threads['pt-fin-thr-003'].archived = true;
          }
          if (r.threads?.['pt-fin-thr-004']) {
            delete r.threads['pt-fin-thr-004'];
          }
          writeRegistrySnapshotToDb(txDb, r);
        });
      } finally {
        rawDb.close();
      }
    }

    res.end(
      JSON.stringify({
        conversation: {
          id: body.conversationId,
          state: { runState: 'RUN_STATE_IDLE' },
          annotations: { archived: false },
        },
      }),
    );
  });

  const makeReadyThread = (threadId, seq, wtPath, branchName, convId, title) => ({
    threadId,
    projectSeq: seq,
    localId: formatSeqLocalId(seq),
    displayId: formatSeqLocalId(seq),
    conversationId: convId,
    coordinatorId: 'coord-fin-active',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtPath,
    branch: branchName,
    baseRef: 'dev',
    title,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
  });
  function formatSeqLocalId(seq) {
    return `thr-${String(seq).padStart(3, '0')}`;
  }

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-fin-active',
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-fin',
    defaultBranch: 'dev',
    title: '[Coordinator] Final Review Repo',
  };
  reg.threads['pt-fin-thr-001'] = makeReadyThread(
    'pt-fin-thr-001',
    1,
    wtAck,
    'thread/thr-001-ack',
    workerConvId,
    'Confirmation Prompt Ending Summary',
  );
  saveRegistry(reg);

  // 1. P1-1 Before review/read: unread summary ending with '?' -> BOTH frontend & backend exclude it
  const snapUnread = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
    backgroundSideEffects: false,
  });
  assert.equal(snapUnread.threads.length, 1);
  assert.equal(snapUnread.threads[0].waitingReason, 'confirm');
  assert.deepEqual(uiGetArchivable(snapUnread.threads, snapUnread), []);
  assert.deepEqual(listArchivableWorktreeThreads({ workspacePath: repoDir }), []);

  const resUnread = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
    threadIds: ['pt-fin-thr-001'],
  });
  assert.equal(resUnread.ok, false);
  assert.equal(resUnread.count, 0);
  assert.equal(existsSync(captureFile), false);

  // 2. P1-1 After markThreadRead(): acknowledgedStepIndex matches lastStepIndex -> BOTH frontend & backend allow archiving!
  await markThreadRead({
    threadId: 'pt-fin-thr-001',
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
  });
  const afterReadThread = loadRegistry().threads['pt-fin-thr-001'];
  assert.equal(afterReadThread.acknowledgedStepIndex, 3);
  assert.equal(afterReadThread.waitingReason, '');
  assert.equal(afterReadThread.bucket, 'idle');

  const snapRead = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
    backgroundSideEffects: false,
  });
  assert.deepEqual(
    uiGetArchivable(snapRead.threads, snapRead).map((x) => x.threadId),
    ['pt-fin-thr-001'],
  );
  assert.deepEqual(
    listArchivableWorktreeThreads({ workspacePath: repoDir }).map((x) => x.threadId),
    ['pt-fin-thr-001'],
  );

  const resRead = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
    threadIds: ['pt-fin-thr-001'],
    locale: 'zh-CN',
  });
  assert.equal(resRead.ok, true);
  assert.equal(resRead.count, 1);
  assert.equal(existsSync(captureFile), true);
  rmSync(captureFile, { force: true });

  // 3. P2-2: Slow LS (> 1500ms timeout) triggers fail-closed block without invoking agentapi
  lsMode = 'timeout_slow';
  const resTimeout = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
    threadIds: ['pt-fin-thr-001'],
  });
  assert.equal(resTimeout.ok, false);
  assert.equal(resTimeout.count, 0);
  assert.equal(existsSync(captureFile), false, 'LS timeout fail-closed must never call agentapi');

  // 4. P2-1: Concurrent cancel, archive, and record deletion during async probe are merged from latestReg; unaffected sibling still passes
  const regP2 = loadRegistry();
  regP2.threads['pt-fin-thr-002'] = makeReadyThread(
    'pt-fin-thr-002',
    2,
    wtCxl,
    'thread/thr-002-cxl',
    'conv_final_review_worker_002',
    'Concurrent Canceled',
  );
  regP2.threads['pt-fin-thr-003'] = makeReadyThread(
    'pt-fin-thr-003',
    3,
    wtArch,
    'thread/thr-003-arch',
    'conv_final_review_worker_003',
    'Concurrent Archived',
  );
  regP2.threads['pt-fin-thr-004'] = makeReadyThread(
    'pt-fin-thr-004',
    4,
    wtDel,
    'thread/thr-004-del',
    'conv_final_review_worker_004',
    'Concurrent Deleted',
  );
  regP2.threads['pt-fin-thr-005'] = makeReadyThread(
    'pt-fin-thr-005',
    5,
    wtKeep,
    'thread/thr-005-keep',
    'conv_final_review_worker_005',
    'Surviving Ready Worktree',
  );
  saveRegistry(regP2);

  // First verify all 3 doomed candidates alone fail cleanly (count = 0) when mutated mid-probe
  lsMode = 'concurrent_mutations_during_probe';
  probeHookFired = false;
  const resOnlyMutated = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
    threadIds: ['pt-fin-thr-002', 'pt-fin-thr-003', 'pt-fin-thr-004'],
  });
  assert.equal(resOnlyMutated.ok, false);
  assert.equal(resOnlyMutated.count, 0);
  assert.equal(existsSync(captureFile), false);

  // Verify deleted record stays excluded and canceled/archived stay excluded while unaffected pt-fin-thr-005 still archives
  const regP2Verify = loadRegistry();
  assert.equal(regP2Verify.threads['pt-fin-thr-004'], undefined, 'deleted thread must be gone from registry');
  assert.ok(regP2Verify.threads['pt-fin-thr-002'].canceledAt);
  assert.equal(regP2Verify.threads['pt-fin-thr-003'].archived, true);

  lsMode = 'idle';
  const resKeepOnly = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'coord-fin-active',
    threadIds: ['pt-fin-thr-002', 'pt-fin-thr-003', 'pt-fin-thr-004', 'pt-fin-thr-005'],
    locale: 'zh-CN',
  });
  assert.equal(resKeepOnly.ok, true);
  assert.equal(resKeepOnly.count, 1);
  assert.deepEqual(resKeepOnly.threadIds, ['pt-fin-thr-005']);
  assert.equal(existsSync(captureFile), true);
});
