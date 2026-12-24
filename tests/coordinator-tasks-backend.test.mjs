import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  closeStoreDb,
  CURRENT_SCHEMA_VERSION,
  getDbArchivedCacheStamp,
  openRawDatabase,
  openStoreDb,
  queryArchivedTasksForDigestByScope,
  queryArchivedTasksRawRowsByScope,
  queryTasksByScope,
  runInWriteTransaction,
  upsertTaskInDb,
  upsertThreadInDb,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  buildCachedStateSnapshot,
  buildStateTasksPayload,
  buildWorkerPrompt,
  dispatchThread,
  executeTaskAction,
  getScopeArchivedTasksSummaryFromDb,
  getStorePerfCounters,
  getThreadDetail,
  initCoordinator,
  isSameScopeKey,
  listTasksForScope,
  loadRegistry,
  manageTasks,
  mutateRegistry,
  normalizeKey,
  rebindCoordinator,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveRegistry,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import {
  buildDossierRefreshPrompt,
  buildTaskDossierTemplate,
  computeArchivedTasksDigest,
  computeTasksDigest,
  createTaskService,
  normalizeTaskLabels,
  normalizeTaskRecord,
  normalizeTaskScopeKey,
  sanitizeTaskIssueRef,
  sanitizeTaskLabels,
  TASK_LABEL_MAX_LEN,
  TASK_LABELS_MAX_COUNT,
} from '../lib/tasks.mjs';
import { splitWorkerAssignment } from '../lib/transcript.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createTempEnv(t, prefix = 'pt-tasks-stage1-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'APT_PLUGIN_ROOT',
    'PROJECT_THREADS_PLUGIN_ROOT',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.APT_PLUGIN_ROOT;
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  resetModelConfigCache();
  resetRepoInfoCache();
  resetStorePerfCaches();

  const preCleanups = [];
  t.after(async () => {
    for (const fn of preCleanups) {
      try {
        await fn();
      } catch {
        // Ignore pre-cleanup errors
      }
    }
    resetModelConfigCache();
    resetRepoInfoCache();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, preCleanups };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

function writeMockAgentApi(tempRoot, captureLog) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-agentapi.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-agentapi.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  chmodSync(shFile, 0o755);
  return shFile;
}

function writeTranscript(appDataDir, convId, steps) {
  const txDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  const txPath = join(txDir, 'transcript.jsonl');
  writeFileSync(txPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  return txPath;
}

async function startMockLs(t, { conversations = {}, onGetConversation = null } = {}) {
  const createCalls = [];
  const sendCalls = [];
  const getCalls = [];
  const updateCalls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', async () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createCalls.push(payload);
        const id = `conv-mock-${createCalls.length}`;
        conversations[id] = {
          id,
          title: payload.title || '',
          state: { runState: 'RUN_STATE_RUNNING' },
          metadata: {
            projectId: payload.projectId || '',
            environmentId: payload.environmentId || '',
          },
          lastModifiedTime: new Date().toISOString(),
        };
        res.end(JSON.stringify({ conversation: conversations[id] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        getCalls.push(payload.conversationId || '');
        if (typeof onGetConversation === 'function') {
          await onGetConversation(payload.conversationId || '', payload, conversations);
        }
        const conv = conversations[payload.conversationId];
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        updateCalls.push(payload);
        const conv = conversations[payload.conversationId];
        if (conv && payload.title) conv.title = payload.title;
        if (conv && payload.archived !== undefined) {
          conv.archived = Boolean(payload.archived);
        }
        res.end(JSON.stringify({ conversation: conv || { id: payload.conversationId } }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetCascadeModelConfigData') {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetCascadeTrajectoryGeneratorMetadata') {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        sendCalls.push(payload);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const addr = server.address();
  process.env.ANTIGRAVITY_LS_ADDRESS = `http://127.0.0.1:${addr.port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
  t.after(() => new Promise((r) => {
    server.closeAllConnections?.();
    server.close(() => r());
    server.unref?.();
  }));
  return { createCalls, sendCalls, getCalls, updateCalls, conversations };
}

function spawnProcAsync(command, args, { cwd, env, input = '', timeoutMs = 15000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      rejectPromise(new Error(`Process timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
    if (input) {
      child.stdin.write(input, 'utf8');
    }
    child.stdin.end();
  });
}

async function callMcpBatch(env, requests, pluginRootOverride = '') {
  const input = `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const res = await spawnProcAsync(process.execPath, ['mcp/server.mjs'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ...(pluginRootOverride
        ? {
            APT_PLUGIN_ROOT: pluginRootOverride,
            PROJECT_THREADS_PLUGIN_ROOT: pluginRootOverride,
          }
        : {}),
    }),
    input,
  });
  assert.equal(res.status, 0, `MCP server exited with ${res.status}: ${res.stderr}`);
  const lines = res.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return lines;
}

test('Issue #39 Stage 1: project-scoped tsk-NNN allocation, legacy registry compat, cache clone, and issueRef sanitization', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-model-');
  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  // Registry without taskSeqs / tasks loads cleanly from SQLite
  saveRegistry({
    version: 1,
    seq: 2,
    coordinators: {
      [keyA]: { key: keyA, conversationId: 'coord-a', workspacePath: repoA, repoRoot: repoA },
      [keyB]: { key: keyB, conversationId: 'coord-b', workspacePath: repoB, repoRoot: repoB },
    },
    threads: {
      'thr-legacy-1': {
        threadId: 'thr-legacy-1',
        workspaceKey: keyA,
        conversationId: 'conv-legacy-1',
        coordinatorId: 'coord-a',
        title: 'Legacy ungrouped thread',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        createdAt: '2026-11-29T00:00:00.000Z',
      },
    },
  });
  const initialReg = loadRegistry({ bypassCache: true });
  assert.deepEqual(initialReg.taskSeqs, {});
  assert.deepEqual(initialReg.tasks, {});

  // Both Project A and Project B allocate tsk-001 independently with pt-<scopeHash8>-tsk-001 keys
  const createA1 = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'coord-a',
    title: 'Project A first task',
    issueRef: '#36',
    summary: 'Initial summary',
  });
  const createB1 = await manageTasks({
    action: 'create',
    workspacePath: repoB,
    coordinatorId: 'coord-b',
    title: 'Project B first task',
    issueRef: 'agy-plugins/APT#39',
  });
  const createA2 = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'coord-a',
    title: 'Project A second task',
    issueRef: 'https://github.com/agy-plugins/APT/issues/39',
  });

  assert.equal(createA1.task.localId, 'tsk-001');
  assert.equal(createA1.task.id, 'tsk-001');
  assert.equal(createA1.task.projectSeq, 1);
  assert.match(createA1.task.taskKey, /^pt-[a-f0-9]{8}-tsk-001$/);
  assert.equal(createB1.task.localId, 'tsk-001');
  assert.match(createB1.task.taskKey, /^pt-[a-f0-9]{8}-tsk-001$/);
  assert.notEqual(createA1.task.taskKey, createB1.task.taskKey);
  assert.equal(createA2.task.localId, 'tsk-002');

  // Verify loadRegistry cache hit clones taskSeqs & tasks safely without shared mutation
  const snap1 = loadRegistry();
  const snap2 = loadRegistry(); // cache hit -> cloneRegistrySnapshot
  assert.equal(snap2.taskSeqs[keyA], 2);
  assert.equal(snap2.taskSeqs[keyB], 1);
  snap1.tasks[createA1.task.taskKey].threadIds.push('mutated-in-memory');
  snap1.tasks[createA1.task.taskKey].threadLinks['mutated'] = { state: 'linked', updatedAt: '2026-11-30T00:00:00Z' };
  const snap3 = loadRegistry();
  assert.deepEqual(snap3.tasks[createA1.task.taskKey].threadIds, []);
  assert.equal(snap3.tasks[createA1.task.taskKey].threadLinks.mutated, undefined);

  // issueRef security whitelist: accept Linear short ID, reject unsafe protocols & control chars
  const createShort = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'coord-a',
    title: 'Linear issue task',
    issueRef: 'APT-123',
  });
  assert.equal(createShort.task.issueRef, 'APT-123');

  for (const badRef of [
    'javascript:alert(1)',
    'DATA:text/html,<script>alert(1)</script>',
    'http://example.com/issue/1',
    'file:///C:/secret.txt',
    '#39\nInjected: true',
    '#39\x00null',
    '<script>alert(1)</script>',
  ]) {
    await assert.rejects(
      () =>
        manageTasks({
          action: 'create',
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          title: 'Bad issue ref',
          issueRef: badRef,
        }),
      /Invalid issueRef/,
    );
  }
});

test('Issue #39 SQLite: atomic manageTasks preserves monotonic taskSeqs, status transitions, and 1 Task : N Threads integrity under concurrent ops', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-merge-');
  const repoA = join(env.tempRoot, 'repo-merge');
  initGitRepo(repoA);
  const keyA = normalizeKey(repoA);

  const reg0 = loadRegistry({ bypassCache: true });
  reg0.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-merge',
    workspacePath: repoA,
    repoRoot: repoA,
  };
  reg0.threads['pt-m-thr-001'] = {
    threadId: 'pt-m-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    conversationId: 'conv-m-1',
    coordinatorId: 'coord-merge',
    workspaceKey: keyA,
    title: 'Thread 1',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-30T01:00:00.000Z',
    updatedAt: '2026-11-30T01:00:00.000Z',
  };
  reg0.threads['pt-m-thr-002'] = {
    threadId: 'pt-m-thr-002',
    projectSeq: 2,
    localId: 'thr-002',
    conversationId: 'conv-m-2',
    coordinatorId: 'coord-merge',
    workspaceKey: keyA,
    title: 'Thread 2',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-30T01:01:00.000Z',
    updatedAt: '2026-11-30T01:01:00.000Z',
  };
  saveRegistry(reg0);

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    title: 'Atomic SQL task',
    threadIds: ['thr-001', 'thr-002'],
  });
  const tk = created.task.taskKey;
  assert.deepEqual(loadRegistry({ bypassCache: true }).tasks[tk].threadIds, [
    'pt-m-thr-001',
    'pt-m-thr-002',
  ]);

  // Process B unlinks thr-002 and completes the task
  await manageTasks({
    action: 'unlink_thread',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    taskId: tk,
    threadId: 'thr-002',
  });
  await manageTasks({
    action: 'complete',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    taskId: tk,
    summary: 'Done on disk',
  });

  // Updating title via manageTasks must preserve completed status and never resurrect unlinked thr-002 or regress taskSeqs
  await manageTasks({
    action: 'update',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    taskId: tk,
    title: 'Updated title after completion',
  });

  const afterComplete = loadRegistry({ bypassCache: true });
  assert.equal(afterComplete.taskSeqs[keyA], 1);
  assert.equal(afterComplete.tasks[tk].title, 'Updated title after completion');
  assert.equal(afterComplete.tasks[tk].status, 'completed');
  assert.deepEqual(afterComplete.tasks[tk].threadIds, ['pt-m-thr-001']);
  assert.equal(afterComplete.threads['pt-m-thr-002'].taskId, '');

  // Explicit reopen advances statusUpdatedAt strictly and MUST override completed status
  const reopened = await manageTasks({
    action: 'update',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    taskId: tk,
    status: 'active',
  });
  assert.equal(reopened.task.status, 'active');
  assert.equal(reopened.task.completedAt, '');

  // Create second task and concurrently link thr-001 -> SQLite task_thread_links enforces single owner
  const created2 = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    title: 'Second SQL task',
  });
  const tk2 = created2.task.taskKey;
  await manageTasks({
    action: 'link_thread',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    taskId: tk2,
    threadId: 'thr-001',
  });
  const afterTransfer = loadRegistry({ bypassCache: true });
  assert.equal(afterTransfer.taskSeqs[keyA], 2);
  assert.equal(afterTransfer.threads['pt-m-thr-001'].taskId, tk2);
  assert.deepEqual(afterTransfer.tasks[tk].threadIds, []);
  assert.deepEqual(afterTransfer.tasks[tk2].threadIds, ['pt-m-thr-001']);

  // Archive task and verify archived status persists cleanly
  await manageTasks({
    action: 'archive',
    workspacePath: repoA,
    coordinatorId: 'coord-merge',
    taskId: tk,
  });
  assert.equal(loadRegistry({ bypassCache: true }).tasks[tk].status, 'archived');
});

test('Issue #39 Stage 1: MCP manage_tasks (all 7 actions), fail-closed isolation, retired guard, atomic batch create, archive safety, and drift notice', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-mcp-');
  const repoA = join(env.tempRoot, 'mcp-repo-a');
  const repoB = join(env.tempRoot, 'mcp-repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  // Create a dirty worktree for thr-002 in Project A to verify archive task NEVER removes dirty worktree
  const wtDirty = join(env.tempRoot, 'wt-dirty-a2');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002-dirty', wtDirty, 'main'], { cwd: repoA });
  writeFileSync(join(wtDirty, 'dirty.txt'), 'uncommitted work\n', 'utf8');

  const reg = loadRegistry({ bypassCache: true });
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-a-active',
    retiredCoordinatorIds: ['coord-a-retired'],
    workspacePath: repoA,
    repoRoot: repoA,
    projectId: 'proj-a',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-b-active',
    workspacePath: repoB,
    repoRoot: repoB,
    projectId: 'proj-b',
  };
  reg.projectSeqs = { [keyA]: 2, [keyB]: 1 };
  reg.threads = {
    'pt-a-thr-001': {
      threadId: 'pt-a-thr-001',
      projectSeq: 1,
      localId: 'thr-001',
      conversationId: 'conv-uuid-a1',
      coordinatorId: 'coord-a-active',
      workspaceKey: keyA,
      projectId: 'proj-a',
      title: 'Research API',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: true,
      createdAt: '2026-11-30T02:00:00.000Z',
    },
    'pt-a-thr-002': {
      threadId: 'pt-a-thr-002',
      projectSeq: 2,
      localId: 'thr-002',
      conversationId: 'conv-uuid-a2',
      coordinatorId: 'coord-a-active',
      workspaceKey: keyA,
      projectId: 'proj-a',
      title: 'Dirty feature worktree',
      worktreePath: wtDirty,
      branch: 'thread/thr-002-dirty',
      runState: 'RUN_STATE_RUNNING',
      bucket: 'working',
      archived: false,
      createdAt: '2026-11-30T02:05:00.000Z',
    },
    'pt-b-thr-001': {
      threadId: 'pt-b-thr-001',
      projectSeq: 1,
      localId: 'thr-001',
      conversationId: 'conv-uuid-b1',
      coordinatorId: 'coord-b-active',
      workspaceKey: keyB,
      projectId: 'proj-b',
      title: 'Foreign thread B1',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
      createdAt: '2026-11-30T02:06:00.000Z',
    },
  };
  saveRegistry(reg);

  // 3. Atomic create fail-closed when threadIds includes cross-project thread (verified in isolation BEFORE any successful create)
  const failBatch = await callMcpBatch(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'create',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          title: 'Should roll back completely',
          threadIds: ['thr-001', 'pt-b-thr-001'],
        },
      },
    },
  ]);
  const failCreateRes = failBatch.find((m) => m.id === 3).result;
  assert.equal(failCreateRes.isError, true);
  assert.match(failCreateRes.content[0].text, /Cross-project access denied/);
  assert.equal(loadRegistry({ bypassCache: true }).taskSeqs[keyA] || 0, 0);
  assert.deepEqual(loadRegistry({ bypassCache: true }).tasks, {});

  const msgs = await callMcpBatch(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    // 4. Valid create linking archived thr-001 + active thr-002
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'create',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          title: 'Task Alpha',
          issueRef: '#39',
          summary: 'Stage 1 rollout',
          threadIds: ['thr-001', '#2'],
        },
      },
    },
    // 5. Create Task Beta and reassign thr-002 from Task Alpha via link_thread (UUID supported)
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'create',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          title: 'Task Beta',
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'link_thread',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          taskId: 'tsk-002',
          threadId: 'conv-uuid-a2',
        },
      },
    },
    // 7. forceReassign=false must reject moving thr-002 back to tsk-001
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'link_thread',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          taskId: 'tsk-001',
          threadId: 'thr-002',
          forceReassign: false,
        },
      },
    },
    // 8. unlink_thread with mismatched taskId must reject
    {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'unlink_thread',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          taskId: 'tsk-001',
          threadId: 'thr-002',
        },
      },
    },
    // 9. update Task Beta
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          taskId: 'tsk-002',
          status: 'blocked',
          summary: 'Waiting on review',
        },
      },
    },
    // 10. list tasks
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'list',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          includeThreads: true,
        },
      },
    },
    // 11. complete Task Beta (warns on active thr-002)
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'complete',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          taskId: 'tsk-002',
          summary: 'Completed logic',
        },
      },
    },
    // 12. archive Task Beta (returns remainingActiveThreads and MUST NOT delete dirty worktree!)
    {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'archive',
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          taskId: 'tsk-002',
        },
      },
    },
    // 13-17. Fail-closed checks: empty scope, workspaceKey='*', retired coordinator, unregistered coordinator, cross-project task
    { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'manage_tasks', arguments: { action: 'list' } } },
    { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'manage_tasks', arguments: { action: 'list', workspaceKey: '*' } } },
    { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'manage_tasks', arguments: { action: 'list', workspacePath: repoA, coordinatorId: 'coord-a-retired' } } },
    { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'manage_tasks', arguments: { action: 'list', coordinatorId: 'coord-unregistered-xyz' } } },
    { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'manage_tasks', arguments: { action: 'update', workspacePath: repoB, coordinatorId: 'coord-b-active', taskId: 'tsk-001', title: 'Hijack' } } },
    // 18. list_threads with taskId='ungrouped'
    { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'list_threads', arguments: { workspacePath: repoB, coordinatorId: 'coord-b-active', taskId: 'ungrouped' } } },
  ]);

  const byId = new Map(msgs.map((m) => [m.id, m.result]));

  // tools/list assertions
  const tools = byId.get(2).tools;
  assert.equal(tools.length, 10, 'MCP server must expose 10 tools including manage_tasks and manage_task_todos');
  const manageTasksTool = tools.find((x) => x.name === 'manage_tasks');
  assert.ok(manageTasksTool, 'manage_tasks must be registered in tools/list');
  assert.deepEqual(manageTasksTool.inputSchema.properties.action.enum, [
    'create',
    'update',
    'list',
    'link_thread',
    'unlink_thread',
    'complete',
    'archive',
    'get_dossier',
    'update_dossier',
    'attach_doc',
    'detach_doc',
  ]);
  const dispatchTool = tools.find((x) => x.name === 'dispatch_thread');
  assert.ok(dispatchTool.inputSchema.properties.taskId, 'dispatch_thread must expose taskId');
  const listTool = tools.find((x) => x.name === 'list_threads');
  assert.ok(listTool.inputSchema.properties.taskId, 'list_threads must expose taskId');

  // 4. Valid create allocated tsk-001
  assert.notEqual(byId.get(4).isError, true);
  assert.equal(byId.get(4).structuredContent.task.localId, 'tsk-001');
  assert.deepEqual(byId.get(4).structuredContent.linkedThreadIds, ['pt-a-thr-001', 'pt-a-thr-002']);

  // 5-6. Reassigned thr-002 to tsk-002
  assert.equal(byId.get(5).structuredContent.task.localId, 'tsk-002');
  const linkRes = byId.get(6).structuredContent;
  assert.equal(linkRes.previousTaskLocalId, 'tsk-001');
  assert.match(linkRes.previousTaskId, /^pt-[a-f0-9]{8}-tsk-001$/);

  // 7-8. forceReassign=false & mismatched unlink_thread fail cleanly
  assert.equal(byId.get(7).isError, true);
  assert.match(byId.get(7).content[0].text, /already linked/);
  assert.equal(byId.get(8).isError, true);
  assert.match(byId.get(8).content[0].text, /not linked to task/);

  // 9-10. Update & list counts
  assert.equal(byId.get(9).structuredContent.task.status, 'blocked');
  const listed = byId.get(10).structuredContent;
  assert.equal(listed.tasks.length, 2);
  const tsk1 = listed.tasks.find((x) => x.localId === 'tsk-001');
  const tsk2 = listed.tasks.find((x) => x.localId === 'tsk-002');
  assert.equal(tsk1.counts.archived, 1);
  assert.equal(tsk1.counts.active, 0);
  assert.equal(tsk2.counts.running, 1);

  // 11-12. Complete & Archive preserve dirty worktree!
  const compRes = byId.get(11).structuredContent;
  assert.equal(compRes.task.status, 'completed');
  assert.equal(compRes.remainingActiveThreads.length, 1);
  assert.equal(compRes.remainingActiveThreads[0].localId, 'thr-002');

  const archRes = byId.get(12).structuredContent;
  assert.equal(archRes.task.status, 'archived');
  assert.equal(archRes.remainingActiveThreads.length, 1);
  assert.equal(existsSync(join(wtDirty, 'dirty.txt')), true, 'archive task MUST NOT delete dirty worktree');

  // 13-17. Fail-closed guards
  for (const id of [13, 14, 15, 16, 17]) {
    assert.equal(byId.get(id).isError, true, `Request ${id} must fail closed`);
  }
  assert.match(byId.get(15).content[0].text, /retired/i);
  assert.match(byId.get(17).content[0].text, /Task not found in project scope/);

  // 18. list_threads(ungrouped) returns 7-column markdown (no Task col when all ungrouped)
  const ungroupedMd = byId.get(18).content[0].text;
  assert.ok(ungroupedMd.includes('| ID | Engine | Status |'));
  assert.equal(ungroupedMd.includes('| Task |'), false);

  // Drift notice check on manage_tasks with fake plugin root
  const fakePluginRoot = join(env.tempRoot, 'fake-plugin');
  mkdirSync(join(fakePluginRoot, 'lib'), { recursive: true });
  mkdirSync(join(fakePluginRoot, 'mcp'), { recursive: true });
  mkdirSync(join(fakePluginRoot, 'scripts'), { recursive: true });
  mkdirSync(join(fakePluginRoot, 'sidecars', 'threads'), { recursive: true });
  mkdirSync(join(fakePluginRoot, 'sidecars', 'threads', 'remote'), { recursive: true });
  mkdirSync(join(fakePluginRoot, 'lib', 'engines'), { recursive: true });
  mkdirSync(join(fakePluginRoot, 'lib', 'remote'), { recursive: true });
  writeFileSync(join(fakePluginRoot, 'plugin.json'), JSON.stringify({ name: 'apt', version: '2.0.1' }), 'utf8');
  for (const rel of DEFAULT_DRIFT_WATCH_FILES) {
    if (rel === 'plugin.json') continue;
    writeFileSync(join(fakePluginRoot, rel), '// stub\n', 'utf8');
  }
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 64);
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/remote/file-stream.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-external-sessions.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh-mirror-pullback.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh-packer.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh-mirror.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/db.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/sqlite-migration.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/tasks.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-client.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-events.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-engine.mjs'));
});

test('Issue #39 Stage 1: dispatchThread(taskId) fail-fast pre-check, dual-engine atomic binding, 1-line prompt, list_threads filtering, archiveThread preservation, rebind migration, callback & hook v20', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-flow-');
  const repoA = join(env.tempRoot, 'flow-repo-a');
  const repoB = join(env.tempRoot, 'flow-repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const agentLog = join(env.tempRoot, 'agentapi.log');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, agentLog);

  const ls = await startMockLs(t, {
    conversations: {
      'conv-coord-a': { id: 'conv-coord-a', title: '[Coordinator] A', state: { runState: 'RUN_STATE_IDLE' }, metadata: {} },
      'conv-coord-b': { id: 'conv-coord-b', title: '[Coordinator] B', state: { runState: 'RUN_STATE_IDLE' }, metadata: {} },
      'conv-coord-a2': { id: 'conv-coord-a2', title: 'New Coord A2', state: { runState: 'RUN_STATE_IDLE' }, metadata: {} },
    },
  });

  await initCoordinator({ workspacePath: repoA, conversationId: 'conv-coord-a' });
  await initCoordinator({ workspacePath: repoB, conversationId: 'conv-coord-b' });

  const taskA1 = (
    await manageTasks({
      action: 'create',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      title: 'Implement OAuth Tasks',
      issueRef: '#39',
    })
  ).task;
  const taskAArch = (
    await manageTasks({
      action: 'create',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      title: 'Archived Task A',
    })
  ).task;
  await manageTasks({
    action: 'archive',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    taskId: taskAArch.localId,
  });
  const taskB1 = (
    await manageTasks({
      action: 'create',
      workspacePath: repoB,
      coordinatorId: 'conv-coord-b',
      title: 'Project B Task',
    })
  ).task;

  // 1. Fail-fast pre-validation in dispatchThread BEFORE creating worktree or LS conversation
  const worktreeBaseA = join(env.tempRoot, '.worktrees', 'flow-repo-a');
  for (const badTaskId of [taskB1.taskKey, 'tsk-999', taskAArch.localId]) {
    await assert.rejects(
      () =>
        dispatchThread({
          workspacePath: repoA,
          coordinatorId: 'conv-coord-a',
          title: 'Should fail fast',
          taskPrompt: 'Do not leak worktree',
          createWorktree: true,
          taskId: badTaskId,
        }),
      /(?:Cross-project access denied|Task not found|archived task)/i,
    );
  }
  assert.equal(ls.createCalls.length, 0, 'fail-fast dispatchThread must not call CreateConversation');
  assert.equal(existsSync(worktreeBaseA), false, 'fail-fast dispatchThread must not create any Git worktree');

  // 2. Antigravity engine dispatchThread(taskId) + prompt verification + ungrouped thread
  const agyThread = await dispatchThread({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    title: '实现任务存储层',
    taskPrompt: '请实现存储层逻辑并运行单测。',
    createWorktree: false,
    taskId: taskA1.localId,
  });
  assert.equal(agyThread.taskId, taskA1.taskKey);
  assert.equal(agyThread.taskLocalId, 'tsk-001');
  const dispatchedPrompt =
    ls.sendCalls[0]?.items?.[0]?.text || ls.createCalls[0]?.prompt?.[0]?.text || '';
  assert.match(dispatchedPrompt, /所属任务.*\[tsk-001\].*Implement OAuth Tasks/);

  const ungroupedThread = await dispatchThread({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    title: 'Quick standalone check',
    taskPrompt: 'Inspect status only.',
    createWorktree: false,
  });
  assert.equal(ungroupedThread.taskId, '');
  assert.equal(ungroupedThread.taskLocalId, '');

  // 3. Codex engine dispatchThread(taskId) atomic binding
  let capturedCodexPrompt = '';
  let triggerCodexExit = null;
  let codexThreadId = '';
  env.preCleanups.push(async () => {
    if (!triggerCodexExit) return;
    const fn = triggerCodexExit;
    triggerCodexExit = null;
    fn({ code: 0, signal: '' });
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const th = codexThreadId ? loadRegistry({ bypassCache: true }).threads?.[codexThreadId] : null;
      if (th?.codex?.exitedAt && (!th?.lastSummary || th?.notifiedCoordinatorAt)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  });
  const codexThread = await dispatchThread({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    title: 'Codex review for task',
    taskPrompt: 'Review storage layer.',
    createWorktree: false,
    engine: 'codex',
    taskId: taskA1.taskKey,
    codexDeps: {
      resolveCodexExecutable: () => ({
        found: true,
        binaryPath: 'codex',
        spawnTarget: { command: 'codex', argsPrefix: [] },
      }),
      execFileFn: (_cmd, _args, _opts, cb) => cb(null, '', ''),
      spawnCodexTurn: ({ promptText, onExit }) => {
        capturedCodexPrompt = promptText;
        triggerCodexExit = onExit;
        return {
          pid: 99999,
          pidStartedAt: '2026-11-30T03:00:00.000Z',
          spawnCommand: 'codex exec',
        };
      },
    },
  });
  codexThreadId = codexThread.threadId;
  assert.equal(codexThread.taskId, taskA1.taskKey);
  assert.equal(codexThread.taskLocalId, 'tsk-001');
  assert.match(capturedCodexPrompt, /Parent Task.*\[tsk-001\].*Implement OAuth Tasks/);

  // Verify buildWorkerPrompt standalone 1-line injection
  const zhPrompt = buildWorkerPrompt({
    threadId: 'thr-001',
    title: '测试',
    taskPrompt: '执行测试',
    taskContext: { localId: 'tsk-001', title: '总任务', issueRef: '#39' },
  });
  assert.match(zhPrompt, /^- \*\*所属任务\*\*: `\[tsk-001\]` 总任务 \(#39\)$/m);

  // 4. syncThreads({ taskId }) filtering skips unrelated LS GetConversation calls
  ls.getCalls.length = 0;
  const filteredSnap = await syncThreads({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    taskId: 'tsk-001',
  });
  assert.equal(filteredSnap.threads.length, 2);
  assert.equal(ls.getCalls.includes(ungroupedThread.conversationId), false, 'filtered syncThreads must skip ungrouped LS polling');

  const ungroupedSnap = await syncThreads({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    taskId: 'ungrouped',
  });
  assert.equal(ungroupedSnap.threads.length, 1);
  assert.equal(ungroupedSnap.threads[0].threadId, ungroupedThread.threadId);

  // Verify MCP list_threads renders Task column when linked threads exist
  const mcpListOut = await callMcpBatch(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_threads', arguments: { workspacePath: repoA, coordinatorId: 'conv-coord-a' } } },
  ]);
  const listMd = mcpListOut.find((m) => m.id === 2).result.content[0].text;
  assert.ok(listMd.includes('| ID | Task | Engine | Status |'));
  assert.ok(listMd.includes('`tsk-001`'));

  // 5. syncCompletionToCoordinator attaches [tsk-NNN]
  writeTranscript(env.appDataDir, agyThread.conversationId, [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>go</USER_REQUEST>' },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '已完成。\n\n### 线程总结\n已完成存储层实现。',
    },
  ]);
  const syncCompRes = await syncCompletionToCoordinator({
    threadId: agyThread.threadId,
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    force: true,
  });
  assert.equal(syncCompRes.ok, true);
  const agentLines = readFileSync(agentLog, 'utf8').trim().split(/\r?\n/);
  assert.ok(agentLines.some((l) => l.includes('[thr-001 Completed] [tsk-001]')));
  assert.ok(agentLines.some((l) => l.includes('Parent Task') && l.includes('[tsk-001]')));

  // 6. archiveThread preserves taskId & computeArchivedDigest changes on link/unlink
  const archAgy = await archiveThread(agyThread.threadId, {
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
  });
  assert.equal(archAgy.thread.taskId, taskA1.taskKey);
  assert.equal(archAgy.thread.taskLocalId, 'tsk-001');

  const archOnly1 = await syncThreads({ workspacePath: repoA, archivedOnly: true });
  assert.equal(archOnly1.archivedThreads[0].taskId, taskA1.taskKey);
  await manageTasks({
    action: 'unlink_thread',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    taskId: taskA1.localId,
    threadId: agyThread.threadId,
  });
  const archOnly2 = await syncThreads({ workspacePath: repoA, archivedOnly: true });
  assert.notEqual(archOnly2.archivedDigest, archOnly1.archivedDigest, 'computeArchivedDigest must invalidate when taskId changes');
  await manageTasks({
    action: 'link_thread',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    taskId: taskA1.localId,
    threadId: agyThread.threadId,
  });

  // 7. Rebind coordinator migrates non-archived tasks in scope A, keeps archived tasks & Project B untouched
  await rebindCoordinator({
    workspacePath: repoA,
    newCoordinatorId: 'conv-coord-a2',
  });
  const regAfterRebind = loadRegistry({ bypassCache: true });
  assert.equal(regAfterRebind.tasks[taskA1.taskKey].coordinatorId, 'conv-coord-a2');
  assert.equal(regAfterRebind.tasks[taskAArch.taskKey].coordinatorId, 'conv-coord-a');
  assert.equal(regAfterRebind.tasks[taskB1.taskKey].coordinatorId, 'conv-coord-b');

  // 8. PreInvocation Hook v20: injects manage_tasks directive + [tsk-NNN] on newlyFinished threads
  const hookReg = loadRegistry({ bypassCache: true });
  hookReg.coordinators[keyA].directiveVersion = 19;
  const hookCodexT = hookReg.threads[codexThread.threadId];
  assert.equal(hookCodexT.coordinatorId, 'conv-coord-a2');
  hookCodexT.pushedToCoordinatorAt = '';
  hookCodexT.notifiedCoordinatorAt = '';
  hookCodexT.lastCompletedAt = new Date(Date.now() + 60000).toISOString();
  hookCodexT.runState = 'RUN_STATE_IDLE';
  hookCodexT.lastSummary = 'Codex finished review';
  if (hookCodexT.codex) {
    hookCodexT.codex.abnormalExit = false;
    hookCodexT.codex.exitCode = 0;
  }
  saveRegistry(hookReg);

  const hookOutRaw = await spawnProcAsync(process.execPath, ['scripts/hook-handler.mjs', 'PreInvocation'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    }),
    input: JSON.stringify({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-coord-a2',
      initialNumSteps: 2,
    }),
  });
  assert.equal(hookOutRaw.status, 0);
  const hookJson = JSON.parse(hookOutRaw.stdout.trim());
  const injectedAll = (hookJson.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(injectedAll, /manage_tasks/);
  assert.match(injectedAll, /\[tsk-001\]/);
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[keyA].directiveVersion, 28);

  // 9. Direct store exports: buildStateTasksPayload, listTasksForScope, executeTaskAction contracts
  const statePayload = buildStateTasksPayload(loadRegistry({ bypassCache: true }), keyA);
  assert.equal(statePayload.tasks.length, 1);
  assert.equal(statePayload.archivedTasksCount, 1);
  assert.equal(statePayload.tasks[0].counts.archived, 1);
  assert.equal(statePayload.tasks[0].counts.active, 1);

  const scopedList = await listTasksForScope({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a2',
    taskId: taskA1.localId,
  });
  assert.equal(scopedList.task.threads.length, 2);
  assert.equal('taskPrompt' in scopedList.task.threads[0], false, 'listTasksForScope returns compact threads');

  const execCreate = await executeTaskAction({
    action: 'task_create',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a2',
    title: 'Sidecar API task',
  });
  assert.equal(execCreate.ok, true);
  assert.equal(execCreate.action, 'task_create');

  const execComplete = await executeTaskAction({
    action: 'task_complete',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a2',
    taskId: execCreate.task.localId,
  });
  assert.equal(execComplete.action, 'task_complete');
  assert.equal(execComplete.task.status, 'completed');

  const execReopen = await executeTaskAction({
    action: 'task_reopen',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a2',
    taskId: execCreate.task.localId,
  });
  assert.equal(execReopen.action, 'task_reopen');
  assert.equal(execReopen.task.status, 'active');

  await assert.rejects(
    () =>
      executeTaskAction({
        action: 'task_create',
        workspacePath: repoA,
        coordinatorId: 'conv-coord-a', // retired!
        title: 'Should reject retired coordinator',
      }),
    /retired/i,
  );
  await assert.rejects(
    () =>
      executeTaskAction({
        action: 'task_update',
        workspacePath: repoB,
        coordinatorId: 'conv-coord-b',
        taskId: execCreate.task.taskKey,
        title: 'Cross project hijack',
      }),
    /Cross-project access denied/,
  );
});

test('Issue #39 Review (thr-256) P1-1 & P1-2: fail-closed dispatch/list_threads scope & retired guards, path/URI normalization without cwd pollution, and unbound coordinatorId rejection', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-rev-p1a-');
  const repoA = join(env.tempRoot, 'rev-repo-a');
  const repoB = join(env.tempRoot, 'rev-repo-b');
  const repoUnbound = join(env.tempRoot, 'rev-repo-unbound');
  initGitRepo(repoA);
  initGitRepo(repoB);
  initGitRepo(repoUnbound);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const keyUnbound = normalizeKey(repoUnbound);

  const ls = await startMockLs(t, {
    conversations: {
      'conv-rev-coord-a': { id: 'conv-rev-coord-a', metadata: { projectId: 'proj-rev-a' }, state: { runState: 'RUN_STATE_IDLE' } },
      'conv-rev-coord-b': { id: 'conv-rev-coord-b', metadata: { projectId: 'proj-rev-b' }, state: { runState: 'RUN_STATE_IDLE' } },
    },
  });

  const reg = loadRegistry({ bypassCache: true });
  reg.projectSeqs[keyA] = 1;
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-rev-coord-a',
    retiredCoordinatorIds: ['conv-rev-retired-a'],
    projectId: 'proj-rev-a',
    workspacePath: repoA,
    repoRoot: repoA,
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'conv-rev-coord-b',
    projectId: 'proj-rev-b',
    workspacePath: repoB,
    repoRoot: repoB,
  };
  reg.threads['pt-rev-thr-001'] = {
    threadId: 'pt-rev-thr-001',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: keyA,
    workspacePath: repoA,
    conversationId: 'conv-rev-w1',
    coordinatorId: 'conv-rev-coord-a',
    projectId: 'proj-rev-a',
    title: 'Thread in A',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-30T01:00:00.000Z',
  };
  reg.threads['pt-rev-thr-u1'] = {
    threadId: 'pt-rev-thr-u1',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: keyUnbound,
    workspacePath: repoUnbound,
    conversationId: 'conv-rev-worker-unbound',
    coordinatorId: '',
    title: 'Thread in Unbound',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-30T01:00:00.000Z',
  };
  saveRegistry(reg);

  const createdA = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'conv-rev-coord-a',
    title: 'Scoped Task A',
    threadId: 'pt-rev-thr-001',
  });
  const createdB = await manageTasks({
    action: 'create',
    workspacePath: repoB,
    coordinatorId: 'conv-rev-coord-b',
    title: 'Scoped Task B',
  });

  // [P1-1] dispatchThread(taskId) MUST reject cross-project & retired coordinatorId BEFORE task validation or LS calls
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoA,
        coordinatorId: 'conv-rev-coord-b',
        title: 'Cross-project coord dispatch',
        taskPrompt: 'Should fail before LS',
        createWorktree: false,
        taskId: createdA.task.localId,
      }),
    /Cross-project access denied/,
  );
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoA,
        coordinatorId: 'conv-rev-retired-a',
        title: 'Retired coord dispatch',
        taskPrompt: 'Should fail before LS',
        createWorktree: false,
        taskId: createdA.task.localId,
      }),
    /retired/i,
  );
  assert.equal(ls.createCalls.length, 0);

  // [P1-1] dispatchThread re-reads latest registry before validating rawTaskId
  await manageTasks({
    action: 'archive',
    workspacePath: repoB,
    coordinatorId: 'conv-rev-coord-b',
    taskId: createdB.task.localId,
  });
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoB,
        coordinatorId: 'conv-rev-coord-b',
        title: 'Dispatch to concurrently archived task',
        taskPrompt: 'Should fail cleanly',
        createWorktree: false,
        taskId: createdB.task.localId,
      }),
    /archived/i,
  );
  assert.equal(ls.createCalls.length, 0);

  // [P1-1] syncThreads & MCP list_threads fail-closed checks + Sidecar retired-tab compatibility
  await assert.rejects(
    () => syncThreads({ taskId: 'tsk-001' }),
    /Project scope is required/,
  );
  await assert.rejects(
    () => syncThreads({ allWorkspaces: true, taskId: 'tsk-001' }),
    /allWorkspaces=true/,
  );
  await assert.rejects(
    () => syncThreads({ workspacePath: repoA, coordinatorId: 'conv-rev-coord-b' }),
    /Cross-project access denied/,
  );
  await assert.rejects(
    () => syncThreads({ workspacePath: repoA, coordinatorId: 'conv-rev-retired-a' }),
    /retired/i,
  );
  await assert.rejects(
    () => syncThreads({ workspacePath: repoA, projectId: 'proj-rev-b', taskId: 'tsk-001' }),
    /Cross-project access denied/,
  );

  // Sidecar /api/state compatibility: omitted taskId and omitted coordinatorId while viewing retired tab works cleanly
  const retiredTabState = await syncThreads({
    workspacePath: repoA,
    conversationId: 'conv-rev-retired-a',
  });
  assert.equal(retiredTabState.threads.length, 1);
  assert.equal(retiredTabState.threads[0].threadId, 'pt-rev-thr-001');

  // MCP list_threads enforces strict retired, cross-project coordinator/project, unscoped/allWorkspaces taskId guards
  const mcpChecks = await callMcpBatch(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_threads', arguments: { workspacePath: repoA, coordinatorId: 'conv-rev-retired-a' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_threads', arguments: { workspacePath: repoA, conversationId: 'conv-rev-retired-a' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_threads', arguments: { workspacePath: repoA, coordinatorId: 'conv-rev-coord-b' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_threads', arguments: { workspacePath: repoA, projectId: 'proj-rev-b' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_threads', arguments: { taskId: 'tsk-001' } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_threads', arguments: { allWorkspaces: true, taskId: 'tsk-001' } } },
  ]);
  for (const id of [2, 3, 4, 5, 6, 7]) {
    const r = mcpChecks.find((m) => m.id === id)?.result;
    assert.equal(r?.isError, true, `MCP list_threads request ${id} must fail closed`);
  }

  // [P1-2] Path / URI normalization without process.cwd() pollution & mixed % parity
  assert.equal(normalizeTaskScopeKey('.'), '');
  assert.equal(normalizeTaskScopeKey('relative/sub'), '');
  assert.equal(normalizeTaskScopeKey('custom-non-path'), '');
  assert.equal(normalizeTaskScopeKey('__global__'), '');
  assert.equal(normalizeTaskScopeKey('file:///C:/repo?q=1'), '');
  assert.equal(normalizeTaskScopeKey('file:///C:/repo#frag'), '');
  assert.equal(normalizeTaskScopeKey('file:///C:/repo%ZZ'), '');

  const pctDir = join(env.tempRoot, '50%done %20 %ZZ');
  mkdirSync(pctDir, { recursive: true });
  assert.equal(normalizeTaskScopeKey(pctDir), normalizeKey(pctDir));

  for (const badParams of [
    { workspacePath: '.' },
    { workspacePath: 'relative/sub' },
    { workspaceKey: 'relative/sub' },
    { workspaceKey: 'arbitrary-key' },
    { workspacePath: `${new URL('file:///').href}${repoA.replace(/\\/g, '/').replace(/^\//, '')}?bad=1` },
    { workspaceKey: `${new URL('file:///').href}${repoA.replace(/\\/g, '/').replace(/^\//, '')}#bad` },
    { workspacePath: repoUnbound, coordinatorId: 'conv-rev-worker-unbound' },
    { workspacePath: repoUnbound, coordinatorId: 'conv-unregistered-unknown' },
    { coordinatorId: 'conv-rev-worker-unbound' },
    { workspacePath: repoUnbound, conversationId: 'conv-rev-worker-unbound' },
  ]) {
    await assert.rejects(
      () =>
        manageTasks({
          action: 'create',
          title: 'Should reject invalid scope or coord',
          ...badParams,
        }),
      /Invalid|fail-closed|worker thread|no bound Coordinator|Unable to resolve/i,
    );
  }
});

test('Issue #39 Review (thr-256) P1-3, P1-4, P2-1, P2-2 & P2-3: bidirectional saveRegistry convergence, syncThreads poll-window sync, cached snapshot parity, dynamic completion unlinking, sanitization, and hook isSameScopeKey', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-rev-p1b-');
  const repoA = join(env.tempRoot, 'conv-repo-a');
  initGitRepo(repoA);
  const keyA = normalizeKey(repoA);

  const agentLog = join(env.tempRoot, 'rev-agentapi.log');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, agentLog);

  // Create real clean worktree for deterministic mid-flight syncCompletionToCoordinator unlink test
  const wtDir = join(env.tempRoot, '.worktrees', 'conv-repo-a', 'thr-002');
  mkdirSync(join(env.tempRoot, '.worktrees', 'conv-repo-a'), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002-rev', wtDir, 'main'], { cwd: repoA });

  const reg = loadRegistry({ bypassCache: true });
  reg.projectSeqs[keyA] = 3;
  reg.taskSeqs[keyA] = 2;
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-coord-conv',
    projectId: 'proj-conv-a',
    workspacePath: repoA,
    repoRoot: repoA,
    defaultBranch: 'main',
  };
  const task1Key = 'pt-conv0001-tsk-001';
  const task2Key = 'pt-conv0001-tsk-002';
  reg.tasks = {
    [task1Key]: {
      taskKey: task1Key,
      id: 'tsk-001',
      localId: 'tsk-001',
      projectSeq: 1,
      workspaceKey: keyA,
      projectId: 'proj-conv-a',
      coordinatorId: 'conv-coord-conv',
      title: 'Original Task 1',
      status: 'active',
      threadIds: ['pt-c-thr-001', 'pt-c-thr-002'],
      threadLinks: {
        'pt-c-thr-001': { state: 'linked', updatedAt: '2026-11-30T01:00:00.000Z' },
        'pt-c-thr-002': { state: 'linked', updatedAt: '2026-11-30T01:00:00.000Z' },
      },
      createdAt: '2026-11-30T01:00:00.000Z',
      updatedAt: '2026-11-30T01:00:00.000Z',
      statusUpdatedAt: '2026-11-30T01:00:00.000Z',
    },
    [task2Key]: {
      taskKey: task2Key,
      id: 'tsk-002',
      localId: 'tsk-002',
      projectSeq: 2,
      workspaceKey: keyA,
      projectId: 'proj-conv-a',
      coordinatorId: 'conv-coord-conv',
      title: 'Target Task 2',
      status: 'active',
      threadIds: [],
      threadLinks: {},
      createdAt: '2026-11-30T01:05:00.000Z',
      updatedAt: '2026-11-30T01:05:00.000Z',
      statusUpdatedAt: '2026-11-30T01:05:00.000Z',
    },
  };
  reg.threads = {
    'pt-c-thr-001': {
      threadId: 'pt-c-thr-001',
      localId: 'thr-001',
      projectSeq: 1,
      workspaceKey: keyA,
      workspacePath: repoA,
      conversationId: 'conv-c-w1',
      coordinatorId: 'conv-coord-conv',
      taskId: task1Key,
      taskLinkUpdatedAt: '2026-11-30T01:00:00.000Z',
      title: 'Active Worker 1',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      createdAt: '2026-11-30T01:00:00.000Z',
    },
    'pt-c-thr-002': {
      threadId: 'pt-c-thr-002',
      localId: 'thr-002',
      projectSeq: 2,
      workspaceKey: keyA,
      workspacePath: repoA,
      repoRoot: repoA,
      worktreePath: wtDir,
      branch: 'thread/thr-002-rev',
      baseRef: 'main',
      conversationId: 'conv-c-w2',
      coordinatorId: 'conv-coord-conv',
      taskId: task1Key,
      taskLinkUpdatedAt: '2026-11-30T01:00:00.000Z',
      title: 'Worktree Worker 2',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      createdAt: '2026-11-30T01:01:00.000Z',
    },
    'pt-c-thr-003': {
      threadId: 'pt-c-thr-003',
      localId: 'thr-003',
      projectSeq: 3,
      workspaceKey: keyA,
      workspacePath: repoA,
      conversationId: 'conv-c-w3',
      coordinatorId: 'conv-coord-conv',
      taskId: '',
      title: 'Active Worker 3',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      createdAt: '2026-11-30T01:02:00.000Z',
    },
  };
  saveRegistry(reg);

  // [P1-3a] Atomic SQL link_thread reassignment preserves strict 1 Task : N Threads ownership
  await manageTasks({
    action: 'link_thread',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-conv',
    taskId: task2Key,
    threadId: 'pt-c-thr-001',
  });
  const convergedReg = loadRegistry({ bypassCache: true });
  assert.equal(convergedReg.threads['pt-c-thr-001'].taskId, task2Key);
  assert.equal(convergedReg.tasks[task1Key].threadIds.includes('pt-c-thr-001'), false);
  const convergedPayload = buildStateTasksPayload(convergedReg, keyA);
  const cTask1 = convergedPayload.tasks.find((x) => x.taskKey === task1Key);
  const cTask2 = convergedPayload.tasks.find((x) => x.taskKey === task2Key);
  assert.deepEqual(cTask1.threadIds, ['pt-c-thr-002']);
  assert.equal(cTask2.threadIds.includes('pt-c-thr-001'), true);

  // Also check collectTaskLinkedThreads() invariant directly if taskIds has stale entry while thread points elsewhere or was unlinked
  const pollutedReg = loadRegistry({ bypassCache: true });
  pollutedReg.tasks[task1Key].threadIds.push('pt-c-thr-001');
  pollutedReg.tasks[task1Key].threadLinks['pt-c-thr-001'] = { state: 'linked', updatedAt: '2026-11-30T00:50:00.000Z' };
  const pollutedCheck = buildStateTasksPayload(pollutedReg, keyA);
  assert.equal(
    pollutedCheck.tasks.find((x) => x.taskKey === task1Key).counts.total,
    1,
    'collectTaskLinkedThreads must filter threads owned by another task',
  );

  // [P1-3b] syncThreads polling window consistency: concurrent link + archive during GetConversation await
  let injectedDuringPoll = false;
  await startMockLs(t, {
    conversations: {
      'conv-c-w1': { id: 'conv-c-w1', state: { runState: 'RUN_STATE_IDLE' }, lastModifiedTime: new Date().toISOString() },
      'conv-c-w2': { id: 'conv-c-w2', state: { runState: 'RUN_STATE_IDLE' }, lastModifiedTime: new Date().toISOString() },
      'conv-c-w3': { id: 'conv-c-w3', state: { runState: 'RUN_STATE_IDLE' }, lastModifiedTime: new Date().toISOString() },
    },
    onGetConversation: async (cid) => {
      if (!injectedDuringPoll && cid === 'conv-c-w1') {
        injectedDuringPoll = true;
        // Reassign pt-c-thr-001 back to task1Key AND archive pt-c-thr-003 concurrently mid-poll
        await manageTasks({
          action: 'link_thread',
          workspacePath: repoA,
          coordinatorId: 'conv-coord-conv',
          taskId: task1Key,
          threadId: 'pt-c-thr-001',
        });
        await archiveThread('pt-c-thr-003', {
          workspacePath: repoA,
          coordinatorId: 'conv-coord-conv',
          removeWorktree: false,
        });
      }
    },
  });

  const liveSyncSnap = await syncThreads({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-conv',
  });
  const liveThr1 = liveSyncSnap.threads.find((th) => th.threadId === 'pt-c-thr-001');
  assert.equal(liveThr1.taskId, task1Key);
  assert.equal(liveThr1.taskLocalId, 'tsk-001');
  assert.equal(liveSyncSnap.archivedCount, 1, 'syncThreads must compute archivedCount from latestReg');
  const sTask1 = liveSyncSnap.tasks.find((x) => x.taskKey === task1Key);
  const sTask2 = liveSyncSnap.tasks.find((x) => x.taskKey === task2Key);
  assert.equal(sTask1.counts.active, 2);
  assert.equal(sTask2.counts.active, 0);

  // [P1-4] buildCachedStateSnapshot() parity on single-project and allWorkspaces branches
  const cachedSingle = buildCachedStateSnapshot({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-conv',
    compact: true,
  });
  assert.equal(cachedSingle.degraded, true);
  assert.deepEqual(cachedSingle.tasks, liveSyncSnap.tasks);
  assert.equal(cachedSingle.tasksDigest, liveSyncSnap.tasksDigest);
  assert.equal(cachedSingle.archivedTasksCount, liveSyncSnap.archivedTasksCount);

  const cachedAll = buildCachedStateSnapshot({ allWorkspaces: true });
  assert.equal(cachedAll.degraded, true);
  assert.deepEqual(cachedAll.tasks, []);
  assert.equal(cachedAll.tasksDigest, '0:0:empty');
  assert.equal(cachedAll.archivedTasksCount, 0);

  // [P2-3] getThreadDetail() unconditionally reloads latestReg even when LS reports no changes (dirty === false)
  await manageTasks({
    action: 'link_thread',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-conv',
    taskId: task2Key,
    threadId: 'pt-c-thr-001',
  });
  const detailAfterLink = await getThreadDetail({
    threadId: 'pt-c-thr-001',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-conv',
    requireScope: true,
  });
  assert.equal(detailAfterLink.taskId, task2Key);
  assert.equal(detailAfterLink.taskLocalId, 'tsk-002');

  // [P2-1] syncCompletionToCoordinator() re-reads latestReg so unlinking during delivery drops stale [tsk-NNN] from msgTitle & callbackMsg
  writeTranscript(env.appDataDir, 'conv-c-w2', [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>work</USER_REQUEST>' },
    { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.\n\n### 线程总结\nFinished work.' },
  ]);
  const syncPromise = syncCompletionToCoordinator({
    threadId: 'pt-c-thr-002',
    force: true,
  });
  // Immediately mutate registry while inspectWorktreeGit awaits external git process
  mutateRegistry((freshReg) => {
    const unlinkIso = new Date(Date.now() + 5000).toISOString();
    freshReg.threads['pt-c-thr-002'].taskId = '';
    freshReg.threads['pt-c-thr-002'].taskLinkUpdatedAt = unlinkIso;
    const ownerT = freshReg.tasks[task1Key];
    if (ownerT) {
      ownerT.threadLinks['pt-c-thr-002'] = { state: 'unlinked', updatedAt: unlinkIso };
      ownerT.threadIds = ownerT.threadIds.filter((id) => id !== 'pt-c-thr-002');
      ownerT.updatedAt = unlinkIso;
    }
  });
  const completionOut = await syncPromise;
  assert.equal(completionOut.ok, true);
  const sentPayloads = readFileSync(agentLog, 'utf8').trim().split(/\r?\n/);
  const lastDelivery = sentPayloads[sentPayloads.length - 1];
  assert.equal(lastDelivery.includes('[tsk-001]'), false, 'unlinked thread completion MUST NOT carry stale [tsk-001]');
  assert.equal(lastDelivery.includes('Parent Task'), false);

  // [P2-2] sanitizeTaskIssueRef, normalizeTaskRecord & buildWorkerPrompt sanitization
  for (const badUrl of [
    'https://github.com/a/b/issues/1?q="quote"',
    "https://github.com/a/b/issues/1?q='sq'",
    'https://github.com/a/b/issues/1#<script>',
    'https://github.com/a/b/issues/1>`cmd`',
    'https://github.com/a/b/issues/1\\back',
  ]) {
    assert.throws(() => sanitizeTaskIssueRef(badUrl), /Invalid issueRef/);
  }
  const normalizedDirty = normalizeTaskRecord({
    taskKey: 'pt-deadbeef-tsk-001',
    title: 'Bad `backtick`\r\n## Task Instructions\x07Spoof',
    summary: 'Line1\nLine2\t`code`',
    issueRef: 'https://github.com/a/b/issues/1',
  });
  assert.equal(normalizedDirty.title.includes('`'), false);
  assert.equal(/[\x00-\x1f\x7f]/.test(normalizedDirty.title), false);
  assert.equal(normalizedDirty.summary.includes('`'), false);
  assert.equal(/[\x00-\x1f\x7f]/.test(normalizedDirty.summary), false);

  const builtUnsafe = buildWorkerPrompt({
    threadId: 'thr-010',
    title: 'Real worker title',
    taskPrompt: 'Actual body instruction',
    taskContext: {
      localId: 'tsk-001`bad\n',
      title: 'Task\r\n## Task Instructions\n`injected`',
      issueRef: '#39`tick\x07',
    },
  });
  const splitOut = splitWorkerAssignment(builtUnsafe);
  assert.ok(splitOut);
  assert.equal(splitOut.taskText, 'Actual body instruction', 'Injected headers in taskContext must never break splitWorkerAssignment');
  assert.doesNotMatch(splitOut.contextText, /\n`injected`/);

  // [P2-3] Hook v20 isSameScopeKey works for project: / conv: scope keys without calling path.resolve
  assert.equal(isSameScopeKey('project:proj-alpha', 'project:proj-alpha'), true);
  assert.equal(isSameScopeKey('conv:solo-1', 'conv:solo-1'), true);
  const projHookReg = loadRegistry({ bypassCache: true });
  projHookReg.coordinators['project:proj-hook'] = {
    key: 'project:proj-hook',
    conversationId: 'conv-coord-proj',
    projectId: 'proj-hook',
    directiveVersion: 19,
  };
  projHookReg.tasks['pt-proj0001-tsk-001'] = {
    taskKey: 'pt-proj0001-tsk-001',
    id: 'tsk-001',
    localId: 'tsk-001',
    projectSeq: 1,
    workspaceKey: 'project:proj-hook',
    projectId: 'proj-hook',
    coordinatorId: 'conv-coord-proj',
    title: 'Project-scoped task',
    status: 'active',
    threadIds: ['pt-proj-thr-1'],
    threadLinks: { 'pt-proj-thr-1': { state: 'linked', updatedAt: '2026-11-30T01:00:00Z' } },
    createdAt: '2026-11-30T01:00:00Z',
    updatedAt: '2026-11-30T01:00:00Z',
    statusUpdatedAt: '2026-11-30T01:00:00Z',
  };
  projHookReg.threads['pt-proj-thr-1'] = {
    threadId: 'pt-proj-thr-1',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: 'project:proj-hook',
    conversationId: 'conv-proj-w1',
    coordinatorId: 'conv-coord-proj',
    taskId: 'pt-proj0001-tsk-001',
    title: 'Project Worker',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastCompletedAt: new Date(Date.now() + 60000).toISOString(),
    lastSummary: 'Proj worker completed',
    createdAt: '2026-11-30T01:00:00Z',
  };
  saveRegistry(projHookReg);

  const projHookOut = await spawnProcAsync(process.execPath, ['scripts/hook-handler.mjs', 'PreInvocation'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    }),
    input: JSON.stringify({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-coord-proj',
      initialNumSteps: 1,
    }),
  });
  assert.equal(projHookOut.status, 0);
  const projHookText = (JSON.parse(projHookOut.stdout.trim()).injectSteps || [])
    .map((s) => s.systemMessage?.systemMessage || '')
    .join('\n');
  assert.match(projHookText, /\[tsk-001\]/);
});

test('Coordinator task archive: MCP manageTasks(action="archive") stays container-only while executeTaskAction/createTaskService isolates per-thread errors', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-arch-iso-');
  const repoDir = join(env.tempRoot, 'repo-iso');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  const mockReg = {
    version: 1,
    seq: 3,
    decisionSeq: 0,
    projectSeqs: { [key]: 3 },
    taskSeqs: { [key]: 2 },
    coordinators: {
      [key]: {
        key,
        conversationId: 'conv-coord-iso',
        projectId: 'proj-iso',
        workspacePath: repoDir,
        repoRoot: repoDir,
        defaultBranch: 'main',
      },
    },
    threads: {
      'pt-iso00001-thr-001': {
        threadId: 'pt-iso00001-thr-001',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: key,
        workspacePath: repoDir,
        repoRoot: repoDir,
        conversationId: 'conv-iso-1',
        coordinatorId: 'conv-coord-iso',
        projectId: 'proj-iso',
        taskId: 'pt-iso00001-tsk-001',
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'MCP container preserved thread',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-iso00001-thr-002': {
        threadId: 'pt-iso00001-thr-002',
        localId: 'thr-002',
        displayId: 'thr-002',
        projectSeq: 2,
        workspaceKey: key,
        workspacePath: repoDir,
        repoRoot: repoDir,
        conversationId: 'conv-iso-2',
        coordinatorId: 'conv-coord-iso',
        projectId: 'proj-iso',
        taskId: 'pt-iso00001-tsk-002',
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Failing thread in task 2',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-iso00001-thr-003': {
        threadId: 'pt-iso00001-thr-003',
        localId: 'thr-003',
        displayId: 'thr-003',
        projectSeq: 3,
        workspaceKey: key,
        workspacePath: repoDir,
        repoRoot: repoDir,
        conversationId: 'conv-iso-3',
        coordinatorId: 'conv-coord-iso',
        projectId: 'proj-iso',
        taskId: 'pt-iso00001-tsk-002',
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Healthy thread in task 2',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    },
    tasks: {
      'pt-iso00001-tsk-001': {
        taskKey: 'pt-iso00001-tsk-001',
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: key,
        projectId: 'proj-iso',
        coordinatorId: 'conv-coord-iso',
        title: 'MCP archive container task',
        status: 'active',
        threadIds: ['pt-iso00001-thr-001'],
        threadLinks: {
          'pt-iso00001-thr-001': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
        },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        statusUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-iso00001-tsk-002': {
        taskKey: 'pt-iso00001-tsk-002',
        id: 'tsk-002',
        localId: 'tsk-002',
        projectSeq: 2,
        workspaceKey: key,
        projectId: 'proj-iso',
        coordinatorId: 'conv-coord-iso',
        title: 'Error isolation task',
        status: 'active',
        threadIds: ['pt-iso00001-thr-002', 'pt-iso00001-thr-003'],
        threadLinks: {
          'pt-iso00001-thr-002': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
          'pt-iso00001-thr-003': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
        },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        statusUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
    },
    decisions: {},
    dismissedAutoDecisions: {},
    inFlightAutoDecisions: {},
    watchdogState: {},
  };
  saveRegistry(mockReg);

  // 1. MCP manageTasks(action="archive") MUST remain container-only even if archiveThreads: true is passed
  const mcpArchRes = await manageTasks({
    action: 'archive',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-iso',
    taskId: 'tsk-001',
    archiveThreads: true,
  });
  assert.equal(mcpArchRes.ok, true);
  assert.equal(mcpArchRes.task.status, 'archived');
  assert.equal('archiveThreads' in mcpArchRes, false);
  assert.equal('threadArchiveSummary' in mcpArchRes, false);
  const regAfterMcp = loadRegistry({ bypassCache: true });
  assert.equal(regAfterMcp.threads['pt-iso00001-thr-001'].archived, false);

  // 2. Single-thread error isolation via createTaskService: failing one thread must not block sibling thread or task archiving
  const isolatedSvc = createTaskService({
    loadRegistry,
    mutateRegistry,
    resolveProjectScope: async () => ({ scopeKey: key, scopeKind: 'workspace', baseDir: repoDir, projectId: 'proj-iso' }),
    resolveScopedThreadTarget: async ({ threadId }) => ({ thread: loadRegistry().threads[threadId] }),
    assertNotRetiredCoordinator: () => {},
    decorateThreadRecord: (th) => th,
    toCompactThreadRecord: (th) => th,
    getThreadDisplayId: (th) => th.localId || th.threadId,
    hasPendingCleanupWorktree: () => false,
    parseAndValidateRawScopeInputs: (input) => ({
      rawWsPath: input.workspacePath || '',
      rawWsKey: input.workspaceKey || '',
      rawCoordId: input.coordinatorId || '',
      rawConvId: input.conversationId || '',
      rawProjId: input.projectId || '',
    }),
    finalizeAuthorizedCoordinatorScope: async ({ reg }) => ({
      reg,
      scopeKey: key,
      coordRecord: reg.coordinators[key],
      registeredCoordId: 'conv-coord-iso',
      scope: { scopeKey: key, baseDir: repoDir, projectId: 'proj-iso' },
    }),
    assertValidConversationIdFormat: () => {},
    lookupCoordinatorForScope: (reg) => reg.coordinators[key],
    inferScopeKeyFromRegistry: () => key,
    archiveThread: async (tid, opts) => {
      assert.equal(opts.forceWorktree, false);
      assert.equal(opts.removeWorktree, true);
      assert.equal(opts.deleteBranch, true);
      if (tid === 'pt-iso00001-thr-002') {
        throw new Error('simulated archive failure for thr-002');
      }
      mutateRegistry((r) => {
        if (r.threads[tid]) r.threads[tid].archived = true;
      });
      return {
        ok: true,
        threadId: tid,
        localId: loadRegistry({ bypassCache: true }).threads[tid].localId,
        archived: true,
        worktreeRemoved: false,
        branchDeleted: false,
        pruned: false,
      };
    },
  });

  const isoActionRes = await isolatedSvc.executeTaskAction({
    action: 'archive',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-iso',
    taskId: 'tsk-002',
    archiveThreads: true,
  });
  assert.equal(isoActionRes.ok, true);
  assert.equal(isoActionRes.action, 'archive');
  assert.equal(isoActionRes.archiveThreads, true);
  assert.equal(isoActionRes.task.status, 'archived');
  assert.deepEqual(isoActionRes.threadArchiveSummary.archivedThreadIds, ['thr-003']);
  assert.deepEqual(isoActionRes.threadArchiveSummary.skippedRunningThreadIds, []);
  assert.equal(isoActionRes.threadArchiveSummary.failedThreads.length, 1);
  assert.equal(isoActionRes.threadArchiveSummary.failedThreads[0].threadId, 'thr-002');
  assert.match(isoActionRes.threadArchiveSummary.failedThreads[0].error, /simulated archive failure/);
  assert.equal(isoActionRes.threadArchiveSummary.worktreeRemovedCount, 0);
  assert.equal(isoActionRes.threadArchiveSummary.worktreePreservedCount, 0);
  const regAfterIso = loadRegistry({ bypassCache: true });
  assert.equal(regAfterIso.threads['pt-iso00001-thr-002'].archived, false);
  assert.equal(regAfterIso.threads['pt-iso00001-thr-003'].archived, true);
});

test('Coordinator task archive [P1-1][P2-2]: inspectThreadRunningState throws isolate cleanly with bounded concurrency (<=6) and mutateUpdateTask re-verifies active coordinator inside mutateRegistry', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-p1p2-');
  const repoDir = join(env.tempRoot, 'repo-p1p2');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  const threads = {};
  const threadIds = [];
  const threadLinks = {};
  for (let i = 1; i <= 8; i += 1) {
    const tid = `pt-p1p2-thr-${String(i).padStart(3, '0')}`;
    const lid = `thr-${String(i).padStart(3, '0')}`;
    threadIds.push(tid);
    threadLinks[tid] = { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' };
    threads[tid] = {
      threadId: tid,
      localId: lid,
      displayId: lid,
      projectSeq: i,
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      conversationId: `conv-p1p2-${i}`,
      coordinatorId: 'conv-coord-active',
      projectId: 'proj-p1p2',
      taskId: 'pt-p1p2-tsk-001',
      taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
      title: `Worker ${i}`,
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
  }

  saveRegistry({
    version: 1,
    seq: 8,
    decisionSeq: 0,
    projectSeqs: { [key]: 8 },
    taskSeqs: { [key]: 2 },
    coordinators: {
      [key]: {
        key,
        conversationId: 'conv-coord-active',
        projectId: 'proj-p1p2',
        workspacePath: repoDir,
        repoRoot: repoDir,
        defaultBranch: 'main',
      },
    },
    threads,
    tasks: {
      'pt-p1p2-tsk-001': {
        taskKey: 'pt-p1p2-tsk-001',
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: key,
        projectId: 'proj-p1p2',
        coordinatorId: 'conv-coord-active',
        title: 'Probe isolation + concurrency task',
        status: 'active',
        threadIds,
        threadLinks,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        statusUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-p1p2-tsk-002': {
        taskKey: 'pt-p1p2-tsk-002',
        id: 'tsk-002',
        localId: 'tsk-002',
        projectSeq: 2,
        workspaceKey: key,
        projectId: 'proj-p1p2',
        coordinatorId: 'conv-coord-active',
        title: 'Coordinator drift guard task',
        status: 'active',
        threadIds: [],
        threadLinks: {},
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        statusUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
    },
    decisions: {},
    dismissedAutoDecisions: {},
    inFlightAutoDecisions: {},
    watchdogState: {},
  });

  let inFlightProbes = 0;
  let maxObservedProbes = 0;
  const archivedAttempted = [];
  const svc = createTaskService({
    loadRegistry,
    mutateRegistry,
    resolveProjectScope: async () => ({
      scopeKey: key,
      scopeKind: 'workspace',
      baseDir: repoDir,
      projectId: 'proj-p1p2',
    }),
    resolveScopedThreadTarget: async ({ threadId }) => ({ thread: loadRegistry().threads[threadId] }),
    assertNotRetiredCoordinator: () => {},
    decorateThreadRecord: (th) => th,
    toCompactThreadRecord: (th) => th,
    getThreadDisplayId: (th) => th.localId || th.threadId,
    hasPendingCleanupWorktree: () => false,
    parseAndValidateRawScopeInputs: (input) => ({
      rawWsPath: input.workspacePath || '',
      rawWsKey: input.workspaceKey || '',
      rawCoordId: input.coordinatorId || '',
      rawConvId: input.conversationId || '',
      rawProjId: input.projectId || '',
    }),
    finalizeAuthorizedCoordinatorScope: async ({ reg }) => ({
      reg,
      scopeKey: key,
      coordRecord: reg.coordinators[key],
      registeredCoordId: 'conv-coord-active',
      scope: { scopeKey: key, baseDir: repoDir, projectId: 'proj-p1p2' },
    }),
    assertValidConversationIdFormat: () => {},
    lookupCoordinatorForScope: (reg) => reg.coordinators[key],
    inferScopeKeyFromRegistry: () => key,
    inspectThreadRunningState: async (th) => {
      inFlightProbes += 1;
      maxObservedProbes = Math.max(maxObservedProbes, inFlightProbes);
      await new Promise((r) => setTimeout(r, 20));
      try {
        if (th.localId === 'thr-002') {
          throw new Error('simulated inspect explosion for thr-002');
        }
        if (th.localId === 'thr-005') {
          return {
            exists: true,
            archived: false,
            running: true,
            probeError: 'LS 503 unavailable',
            thread: th,
          };
        }
        return { exists: true, archived: false, running: th.localId === 'thr-003', thread: th };
      } finally {
        inFlightProbes -= 1;
      }
    },
    archiveThread: async (tid) => {
      archivedAttempted.push(tid);
      mutateRegistry((r) => {
        if (r.threads[tid]) r.threads[tid].archived = true;
      });
      return {
        ok: true,
        threadId: tid,
        localId: loadRegistry({ bypassCache: true }).threads[tid].localId,
        archived: true,
        worktreeRemoved: false,
        branchDeleted: false,
        pruned: false,
      };
    },
  });

  const probeRes = await svc.executeTaskAction({
    action: 'archive',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-active',
    taskId: 'tsk-001',
    archiveThreads: true,
  });
  assert.equal(probeRes.ok, true);
  assert.equal(probeRes.task.status, 'archived');
  assert.ok(maxObservedProbes >= 2 && maxObservedProbes <= 6, `Expected bounded concurrency 2..6, got ${maxObservedProbes}`);
  assert.deepEqual(
    probeRes.threadArchiveSummary.archivedThreadIds.sort(),
    ['thr-001', 'thr-004', 'thr-006', 'thr-007', 'thr-008'],
  );
  assert.deepEqual(probeRes.threadArchiveSummary.skippedRunningThreadIds, ['thr-003']);
  assert.equal(probeRes.threadArchiveSummary.failedThreads.length, 2);
  assert.equal(probeRes.threadArchiveSummary.failedThreads[0].threadId, 'thr-002');
  assert.match(probeRes.threadArchiveSummary.failedThreads[0].error, /simulated inspect explosion/);
  assert.equal(probeRes.threadArchiveSummary.failedThreads[1].threadId, 'thr-005');
  assert.match(probeRes.threadArchiveSummary.failedThreads[1].error, /LS 503/);
  assert.equal(archivedAttempted.includes('pt-p1p2-thr-002'), false);
  assert.equal(archivedAttempted.includes('pt-p1p2-thr-003'), false);
  assert.equal(archivedAttempted.includes('pt-p1p2-thr-005'), false);

  // [P2-2] Mutate-time coordinator drift guard: if coordinator changes to another ID or becomes a worker inside mutateRegistry, fail closed
  let coordFlippedInEntry = false;
  const driftSvc = createTaskService({
    loadRegistry,
    mutateRegistry: (fn) =>
      mutateRegistry((freshReg) => {
        if (!coordFlippedInEntry) {
          coordFlippedInEntry = true;
          freshReg.coordinators[key].conversationId = 'conv-coord-hijacked';
        }
        return fn(freshReg);
      }),
    resolveProjectScope: async () => ({
      scopeKey: key,
      scopeKind: 'workspace',
      baseDir: repoDir,
      projectId: 'proj-p1p2',
    }),
    resolveScopedThreadTarget: async ({ threadId }) => ({ thread: loadRegistry().threads[threadId] }),
    assertNotRetiredCoordinator: () => {},
    decorateThreadRecord: (th) => th,
    toCompactThreadRecord: (th) => th,
    getThreadDisplayId: (th) => th.localId || th.threadId,
    hasPendingCleanupWorktree: () => false,
    parseAndValidateRawScopeInputs: (input) => ({
      rawWsPath: input.workspacePath || '',
      rawWsKey: input.workspaceKey || '',
      rawCoordId: input.coordinatorId || '',
      rawConvId: input.conversationId || '',
      rawProjId: input.projectId || '',
    }),
    finalizeAuthorizedCoordinatorScope: async ({ reg }) => ({
      reg,
      scopeKey: key,
      coordRecord: reg.coordinators[key],
      registeredCoordId: 'conv-coord-active',
      scope: { scopeKey: key, baseDir: repoDir, projectId: 'proj-p1p2' },
    }),
    assertValidConversationIdFormat: () => {},
    lookupCoordinatorForScope: (reg) => reg.coordinators[key],
    inferScopeKeyFromRegistry: () => key,
    archiveThread: async () => ({ ok: true }),
  });

  await assert.rejects(
    () =>
      driftSvc.executeTaskAction({
        action: 'update',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-active',
        taskId: 'tsk-002',
        title: 'Should reject on coordinator drift',
      }),
    /does not match the active Coordinator/,
  );

  // Also reject if active coordinator session matches a worker thread conversation in freshReg
  mutateRegistry((r) => {
    r.coordinators[key].conversationId = 'conv-p1p2-1';
  });
  await assert.rejects(
    () =>
      svc.executeTaskAction({
        action: 'update',
        workspacePath: repoDir,
        coordinatorId: 'conv-p1p2-1',
        taskId: 'tsk-002',
        title: 'Should reject when coordinator is a worker session',
      }),
    /worker thread session/,
  );
  assert.equal(loadRegistry({ bypassCache: true }).tasks['pt-p1p2-tsk-002'].title, 'Coordinator drift guard task');
});

test('Issue #76 Phase 1: normalizeTaskLabels boundaries, SQLite extra_json round-trip (schema v2), issueRef preservation, archivedTasksDigest invalidation & MCP manage_tasks labels', async (t) => {
  // 1. Pure normalizeTaskLabels strict vs tolerant boundary checks
  assert.equal(TASK_LABELS_MAX_COUNT, 12);
  assert.equal(TASK_LABEL_MAX_LEN, 32);

  // Strict write validation
  assert.deepEqual(
    normalizeTaskLabels(['  V2.8.0  ', '', '   ', 'v2.8.0', 'Bug   Fix', 'bug fix', '#76'], { strict: true }),
    ['V2.8.0', 'Bug Fix', '#76'],
  );
  assert.deepEqual(normalizeTaskLabels([], { strict: true }), []);
  assert.deepEqual(normalizeTaskLabels(['x'.repeat(32)], { strict: true }), ['x'.repeat(32)]);

  const twelveLabels = Array.from({ length: 12 }, (_, i) => `label-${i + 1}`);
  assert.deepEqual(normalizeTaskLabels(twelveLabels, { strict: true }), twelveLabels);
  assert.deepEqual(
    normalizeTaskLabels([...twelveLabels, 'LABEL-1', '   '], { strict: true }),
    twelveLabels,
  );

  for (const badType of [null, undefined, 'v2.8.0', 123, { a: 1 }, true]) {
    assert.throws(() => normalizeTaskLabels(badType, { strict: true }), /Invalid labels/);
  }
  for (const badElem of [['ok', 123], ['ok', null], ['ok', {}], ['ok', true]]) {
    assert.throws(() => normalizeTaskLabels(badElem, { strict: true }), /Invalid labels/);
  }
  for (const badCtrl of [['a\nb'], ['a\rb'], ['a\0b'], ['a\tb'], ['  \n  '], ['a\u00b7b']]) {
    assert.throws(() => normalizeTaskLabels(badCtrl, { strict: true }), /Invalid labels/);
  }
  assert.throws(
    () => normalizeTaskLabels(['x'.repeat(33)], { strict: true }),
    /Invalid labels.*32/,
  );
  assert.throws(
    () => normalizeTaskLabels(Array.from({ length: 13 }, (_, i) => `lbl-${i + 1}`), { strict: true }),
    /Invalid labels.*12/,
  );

  // Tolerant hydrate/read normalization
  assert.deepEqual(normalizeTaskLabels(undefined), []);
  assert.deepEqual(normalizeTaskLabels(null), []);
  assert.deepEqual(normalizeTaskLabels('broken-string'), []);
  assert.deepEqual(
    normalizeTaskLabels([
      '  Alpha  ',
      'alpha',
      123,
      null,
      'a\nb\u00b7c',
      'z'.repeat(40),
      ...Array.from({ length: 15 }, (_, i) => `extra-${i}`),
    ]),
    [
      'Alpha',
      'a b-c',
      'z'.repeat(32),
      'extra-0',
      'extra-1',
      'extra-2',
      'extra-3',
      'extra-4',
      'extra-5',
      'extra-6',
      'extra-7',
      'extra-8',
    ],
  );

  // 2. SQLite schema v2 invariant + legacy extra_json hydrateTaskRow() + round-trip
  const env = createTempEnv(t, 'pt-tasks-labels-');
  const repoDir = join(env.tempRoot, 'repo-labels');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  await startMockLs(t, {
    conversations: {
      'conv-coord-lbl': {
        id: 'conv-coord-lbl',
        title: '[Coordinator] Labels',
        state: { runState: 'RUN_STATE_IDLE' },
        metadata: { projectId: 'proj-lbl' },
      },
    },
  });
  await initCoordinator({
    workspacePath: repoDir,
    conversationId: 'conv-coord-lbl',
    projectId: 'proj-lbl',
  });

  const db = openStoreDb(env.stateDir);
  assert.equal(CURRENT_SCHEMA_VERSION, 2);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);

  // Legacy SQLite row without labels in extra_json -> hydrateTaskRow returns labels: []
  db.prepare(
    `INSERT INTO tasks (task_key, local_id, project_seq, workspace_key, project_id, coordinator_id, title, status, issue_ref, summary, created_at, updated_at, extra_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'pt-legacy00-tsk-099',
    'tsk-099',
    99,
    scopeKey,
    'proj-lbl',
    'conv-coord-lbl',
    'Legacy row without labels',
    'active',
    '#99',
    'Legacy summary',
    '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z',
    '{}',
  );
  // Dirty row with malformed/oversized labels in extra_json -> tolerant hydrate never throws
  db.prepare(
    `INSERT INTO tasks (task_key, local_id, project_seq, workspace_key, project_id, coordinator_id, title, status, issue_ref, summary, created_at, updated_at, extra_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'pt-legacy00-tsk-098',
    'tsk-098',
    98,
    scopeKey,
    'proj-lbl',
    'conv-coord-lbl',
    'Dirty extra_json row',
    'active',
    '',
    '',
    '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z',
    JSON.stringify({
      labels: ['  First ', 'first', 999, 'bad\nline', 'y'.repeat(40), ...Array.from({ length: 15 }, (_, i) => `k${i}`)],
    }),
  );

  const hydratedRows = queryTasksByScope(db, scopeKey, { includeArchived: true });
  const legacyHydrated = hydratedRows.find((r) => r.taskKey === 'pt-legacy00-tsk-099');
  assert.deepEqual(legacyHydrated.labels, []);
  assert.equal(legacyHydrated.issueRef, '#99');
  const dirtyHydrated = hydratedRows.find((r) => r.taskKey === 'pt-legacy00-tsk-098');
  assert.equal(dirtyHydrated.labels.length, 12);
  assert.equal(dirtyHydrated.labels[0], 'First');
  assert.equal(dirtyHydrated.labels[1], 'bad line');
  assert.equal(dirtyHydrated.labels[2], 'y'.repeat(32));

  // Remove synthetic legacy rows so sequential numbering & archived count stay clean
  db.prepare('DELETE FROM tasks WHERE task_key IN (?, ?)').run('pt-legacy00-tsk-099', 'pt-legacy00-tsk-098');

  // 3. Create / Update / Clear via manageTasks + verify extra_json & issueRef preservation
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    title: 'Multi-label task',
    summary: 'Initial summary',
    issueRef: 'https://github.com/agy-plugins/APT/issues/76',
    labels: ['  v2.8.0 ', 'Backend', 'V2.8.0', 'TAPD-1008322'],
  });
  assert.equal(created.ok, true);
  assert.deepEqual(created.task.labels, ['v2.8.0', 'Backend', 'TAPD-1008322']);
  assert.equal(created.task.issueRef, 'https://github.com/agy-plugins/APT/issues/76');

  const rawRowCreated = db.prepare('SELECT issue_ref, extra_json FROM tasks WHERE task_key = ?').get(created.task.taskKey);
  assert.equal(rawRowCreated.issue_ref, 'https://github.com/agy-plugins/APT/issues/76');
  assert.deepEqual(JSON.parse(rawRowCreated.extra_json).labels, ['v2.8.0', 'Backend', 'TAPD-1008322']);

  // Omitting labels on update preserves existing labels and issueRef
  const updatedTitleOnly = await manageTasks({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: created.task.localId,
    title: 'Multi-label task renamed',
  });
  assert.deepEqual(updatedTitleOnly.task.labels, ['v2.8.0', 'Backend', 'TAPD-1008322']);
  assert.equal(updatedTitleOnly.task.issueRef, 'https://github.com/agy-plugins/APT/issues/76');

  // Active tasksDigest changes when active task labels change
  const stateActiveBefore = buildStateTasksPayload(loadRegistry({ bypassCache: true }), scopeKey);
  assert.equal(stateActiveBefore.archivedTasksDigest, '0:empty');
  await manageTasks({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: created.task.localId,
    labels: ['v2.8.0', 'MCP'],
  });
  const stateActiveAfter = buildStateTasksPayload(loadRegistry({ bypassCache: true }), scopeKey);
  assert.notEqual(stateActiveAfter.tasksDigest, stateActiveBefore.tasksDigest);

  // Passing [] clears labels & removes `labels` from extra_json while keeping issueRef
  const clearedLabels = await manageTasks({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: created.task.localId,
    labels: [],
  });
  assert.deepEqual(clearedLabels.task.labels, []);
  assert.equal(clearedLabels.task.issueRef, 'https://github.com/agy-plugins/APT/issues/76');
  const rawRowCleared = db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(created.task.taskKey);
  assert.equal('labels' in JSON.parse(rawRowCleared.extra_json), false);

  // Template & prompt rendering with labels
  const tplZh = buildTaskDossierTemplate({
    localId: 'tsk-001',
    title: '标签任务档案',
    status: 'active',
    issueRef: '#76',
    labels: ['v2.8.0', 'Backend'],
  });
  assert.ok(tplZh.includes('- **关联 Issue**: `#76`'));
  assert.ok(tplZh.includes('- **标签**: `v2.8.0`, `Backend`'));

  const promptWithLabels = buildWorkerPrompt({
    threadId: 'thr-011',
    title: '标签测试',
    taskPrompt: '实现功能',
    taskContext: { localId: 'tsk-001', title: '任务一', issueRef: '#76', labels: ['v2.8.0', 'P1'] },
  });
  assert.match(promptWithLabels, /^- \*\*所属任务\*\*: `\[tsk-001\]` 任务一 \(#76\)$/m);
  assert.match(promptWithLabels, /^- \*\*任务标签\*\*: `v2\.8\.0`, `P1`$/m);

  // 4. archivedTasksDigest invalidation on in-place edits of archived tasks (while archivedTasksCount === 1)
  const archTask = (
    await manageTasks({
      action: 'create',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-lbl',
      title: 'Archived target task',
      summary: 'Original archived summary',
      issueRef: '#76',
      labels: ['v2.8.0', 'Phase-1'],
    })
  ).task;
  await manageTasks({
    action: 'archive',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: archTask.localId,
  });

  const snap0 = await syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-lbl' });
  const cached0 = buildCachedStateSnapshot({ workspacePath: repoDir, coordinatorId: 'conv-coord-lbl', compact: true });
  const memPayload0 = buildStateTasksPayload(loadRegistry({ bypassCache: true }), scopeKey);
  const listAll0 = await listTasksForScope({ workspacePath: repoDir, includeArchived: true });
  const listSingle0 = await listTasksForScope({ workspacePath: repoDir, taskId: archTask.localId });

  assert.equal(snap0.archivedTasksCount, 1);
  assert.notEqual(snap0.archivedTasksDigest, '0:empty');
  assert.equal(cached0.archivedTasksDigest, snap0.archivedTasksDigest);
  assert.equal(memPayload0.archivedTasksDigest, snap0.archivedTasksDigest);
  assert.equal(listAll0.archivedTasksDigest, snap0.archivedTasksDigest);
  assert.equal(listSingle0.archivedTasksDigest, snap0.archivedTasksDigest);

  // Edit title in-place on archived task -> archivedTasksCount remains 1, tasksDigest stays unchanged, archivedTasksDigest MUST change!
  await manageTasks({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: archTask.localId,
    title: 'Archived target task v2',
  });
  const snapTitle = await syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-lbl' });
  assert.equal(snapTitle.archivedTasksCount, 1);
  assert.equal(snapTitle.tasksDigest, snap0.tasksDigest, 'active tasksDigest cannot detect in-place archived edit');
  assert.notEqual(snapTitle.archivedTasksDigest, snap0.archivedTasksDigest);

  // Edit summary in-place on archived task
  await manageTasks({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: archTask.localId,
    summary: 'Edited archived summary',
  });
  const snapSummary = await syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-lbl' });
  assert.notEqual(snapSummary.archivedTasksDigest, snapTitle.archivedTasksDigest);

  // Edit labels in-place on archived task
  await manageTasks({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: archTask.localId,
    labels: ['v2.8.0', 'Phase-1', 'Hotfix'],
  });
  const snapLabels = await syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-lbl' });
  assert.notEqual(snapLabels.archivedTasksDigest, snapSummary.archivedTasksDigest);

  // Edit issueRef in-place on archived task
  await manageTasks({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-lbl',
    taskId: archTask.localId,
    issueRef: '#77',
  });
  const snapIssue = await syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-lbl' });
  assert.notEqual(snapIssue.archivedTasksDigest, snapLabels.archivedTasksDigest);
  assert.equal(computeArchivedTasksDigest([]), '0:empty');
  assert.equal(computeTasksDigest([], 0), '0:0:empty');

  // 5. MCP server stdio JSON-RPC end-to-end verification for manage_tasks labels
  const mcpResults = await callMcpBatch(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'create',
          workspacePath: repoDir,
          coordinatorId: 'conv-coord-lbl',
          title: 'MCP Label Task',
          issueRef: '#76',
          labels: ['v2.8.0', 'MCP', 'v2.8.0'],
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update',
          workspacePath: repoDir,
          coordinatorId: 'conv-coord-lbl',
          taskId: 'tsk-003',
          summary: 'Updated via MCP without touching labels',
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'list',
          workspacePath: repoDir,
          coordinatorId: 'conv-coord-lbl',
          includeArchived: true,
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update',
          workspacePath: repoDir,
          coordinatorId: 'conv-coord-lbl',
          taskId: 'tsk-003',
          labels: ['bad\nlabel'],
        },
      },
    },
  ]);

  const byId = new Map(mcpResults.map((m) => [m.id, m.result]));
  const manageTasksTool = byId.get(2).tools.find((x) => x.name === 'manage_tasks');
  assert.deepEqual(manageTasksTool.inputSchema.properties.labels.type, 'array');
  assert.deepEqual(manageTasksTool.inputSchema.properties.labels.items, { type: 'string' });

  const mcpCreate = byId.get(3);
  assert.notEqual(mcpCreate.isError, true);
  assert.deepEqual(mcpCreate.structuredContent.task.labels, ['v2.8.0', 'MCP']);
  assert.match(mcpCreate.content[0].text, /- Labels: `v2\.8\.0`, `MCP`/);

  const mcpUpdate = byId.get(4);
  assert.notEqual(mcpUpdate.isError, true);
  assert.deepEqual(mcpUpdate.structuredContent.task.labels, ['v2.8.0', 'MCP']);
  assert.match(mcpUpdate.content[0].text, /- Labels: `v2\.8\.0`, `MCP`/);

  const mcpList = byId.get(5);
  assert.notEqual(mcpList.isError, true);
  assert.match(mcpList.content[0].text, /\| ID \| Status \| Issue \| Labels \| Threads/);
  assert.match(mcpList.content[0].text, /`v2\.8\.0`, `MCP`/);
  assert.equal(mcpList.structuredContent.archivedTasksDigest, snapIssue.archivedTasksDigest);

  const mcpInvalid = byId.get(6);
  assert.equal(mcpInvalid.isError, true);
  assert.match(mcpInvalid.content[0].text, /Invalid labels/);

  closeStoreDb(env.stateDir);
});

test('Issue #76 Phase 1.1 (thr-616 review): P2/P3 fixes, customExt preservation, dual write-path parity, cross-scope & corrupt JSON, UTF-16 surrogates, worker prompt round-trip, archivedOnly & cache invalidation', async (t) => {
  // 1. UTF-16 surrogate pair boundary handling in tolerant vs strict mode & sanitizeTaskLabels parity
  const emojiBoundary = `${'a'.repeat(31)}\uD83D\uDE80`; // 33 code units, surrogate pair straddling index 32
  const tolerantTruncated = normalizeTaskLabels([emojiBoundary]);
  assert.equal(tolerantTruncated.length, 1);
  assert.equal(tolerantTruncated[0], 'a'.repeat(31));
  assert.equal(tolerantTruncated[0].isWellFormed(), true, 'tolerant truncation must never split UTF-16 surrogate pair');

  assert.throws(
    () => sanitizeTaskLabels(['bad\uD83D']),
    (err) => err?.code === 'invalid_request' && err?.statusCode === 400 && /Invalid labels/.test(err.message),
  );
  // Overlong error message must NOT echo user input keywords (e.g. "not found" / "retired")
  assert.throws(
    () => sanitizeTaskLabels([`not found retired forbidden archived ${'x'.repeat(10)}`]),
    (err) =>
      err?.code === 'invalid_request' &&
      err?.statusCode === 400 &&
      /Invalid labels/.test(err.message) &&
      !/not found|retired|forbidden|archived/i.test(err.message),
  );

  // 2. buildDossierRefreshPrompt without labels omits blank metadata placeholder; buildWorkerPrompt + splitWorkerAssignment round-trip
  const refreshNoLabelsZh = buildDossierRefreshPrompt({
    task: { localId: 'tsk-001', title: '无标签任务', status: 'active', issueRef: '#76', labels: [] },
    locale: 'zh-CN',
  });
  assert.equal(refreshNoLabelsZh.includes('**标签**'), false);
  assert.doesNotMatch(refreshNoLabelsZh, /\*\*状态\*\*[^\n]*\n\n- \*\*档案路径\*\*/);

  const refreshNoLabelsEn = buildDossierRefreshPrompt({
    task: { localId: 'tsk-001', title: 'No label task', status: 'active', labels: [] },
    locale: 'en',
  });
  assert.equal(refreshNoLabelsEn.includes('**Labels**'), false);
  assert.doesNotMatch(refreshNoLabelsEn, /\*\*Status\*\*[^\n]*\n\n- \*\*Dossier Path\*\*/);

  for (const [labelCase, promptLang, labelsIn, body] of [
    ['zh', '实现任务标签逻辑。\n\n保留多行正文。', ['v2.8.0', 'bad`tick', '后端'], '实现任务标签逻辑。\n\n保留多行正文。'],
    ['en', 'Implement task labels.\n\nKeep multiline body.', ['v2.8.0', 'bad`tick', 'Backend'], 'Implement task labels.\n\nKeep multiline body.'],
  ]) {
    const promptText = buildWorkerPrompt({
      threadId: 'thr-001',
      title: labelCase === 'zh' ? '标签任务' : 'Label Task',
      taskPrompt: body,
      taskContext: {
        localId: 'tsk-001',
        title: labelCase === 'zh' ? '任务标题' : 'Task Title',
        issueRef: '#76',
        labels: labelsIn,
      },
    });
    const split = splitWorkerAssignment(promptText);
    assert.ok(split, `splitWorkerAssignment must parse ${promptLang} prompt with task labels`);
    assert.equal(split.taskText, body, `${promptLang} taskText round-trip must remain exact`);
    assert.match(split.contextText, /`v2\.8\.0`, `badtick`/);
  }

  // 3. SQLite extra_json: customExt preservation, write-path parity, corrupt JSON hydration, empty scopeKey, cross-scope & cache invalidation
  const env = createTempEnv(t, 'pt-tasks-thr616-');
  const repoA = join(env.tempRoot, 'repo-a-616');
  const repoB = join(env.tempRoot, 'repo-b-616');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  await startMockLs(t, {
    conversations: {
      'conv-coord-616-a': { id: 'conv-coord-616-a', title: '[Coordinator] A', state: { runState: 'RUN_STATE_IDLE' }, metadata: {} },
      'conv-coord-616-b': { id: 'conv-coord-616-b', title: '[Coordinator] B', state: { runState: 'RUN_STATE_IDLE' }, metadata: {} },
    },
  });
  await initCoordinator({ workspacePath: repoA, conversationId: 'conv-coord-616-a' });
  await initCoordinator({ workspacePath: repoB, conversationId: 'conv-coord-616-b' });

  const db = openStoreDb(env.stateDir);
  assert.deepEqual(queryArchivedTasksRawRowsByScope(db, ''), []);
  assert.deepEqual(queryArchivedTasksForDigestByScope(db, ''), []);

  // (a) customExt preservation on clearing labels via []
  const taskCust = (
    await manageTasks({
      action: 'create',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-616-a',
      title: 'Custom ext task',
      labels: ['a'],
    })
  ).task;
  db.prepare('UPDATE tasks SET extra_json = ? WHERE task_key = ?').run(
    JSON.stringify({ labels: ['a'], customExt: { x: 1 } }),
    taskCust.taskKey,
  );
  await manageTasks({
    action: 'update',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-616-a',
    taskId: taskCust.localId,
    labels: [],
  });
  const afterClearExtra = JSON.parse(
    db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(taskCust.taskKey).extra_json,
  );
  assert.equal('labels' in afterClearExtra, false);
  assert.deepEqual(afterClearExtra.customExt, { x: 1 });

  // (b) upsertTaskRowInTx vs writeRegistrySnapshotToDb parity for both non-empty and empty labels
  const parityKey = 'pt-parity01-tsk-050';
  const baseParityTask = {
    taskKey: parityKey,
    id: 'tsk-050',
    localId: 'tsk-050',
    projectSeq: 50,
    workspaceKey: keyA,
    projectId: '',
    coordinatorId: 'conv-coord-616-a',
    title: 'Parity Task',
    status: 'active',
    issueRef: '#76',
    labels: ['  V2.8.0 ', 'v2.8.0', 'Parity'],
    customExt: { nested: true },
    summary: 'Parity summary',
    threadIds: [],
    threadLinks: {},
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    statusUpdatedAt: '2026-12-01T00:00:00.000Z',
    completedAt: '',
    archivedAt: '',
    briefPath: '',
    docs: [],
    roadmapSummary: null,
  };
  upsertTaskInDb(db, parityKey, baseParityTask, { syncLinks: false });
  const extraUpsertNonEmpty = JSON.parse(
    db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(parityKey).extra_json,
  );
  const fullSnap = loadRegistry({ bypassCache: true });
  fullSnap.tasks[parityKey] = structuredClone(baseParityTask);
  writeRegistrySnapshotToDb(db, fullSnap, { countPerf: false });
  const extraSnapNonEmpty = JSON.parse(
    db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(parityKey).extra_json,
  );
  assert.deepEqual(extraSnapNonEmpty, extraUpsertNonEmpty);
  assert.deepEqual(extraSnapNonEmpty.labels, ['V2.8.0', 'Parity']);

  const emptyLabelParityTask = { ...baseParityTask, labels: [] };
  upsertTaskInDb(db, parityKey, emptyLabelParityTask, { syncLinks: false });
  const extraUpsertEmpty = JSON.parse(
    db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(parityKey).extra_json,
  );
  fullSnap.tasks[parityKey] = structuredClone(emptyLabelParityTask);
  writeRegistrySnapshotToDb(db, fullSnap, { countPerf: false });
  const extraSnapEmpty = JSON.parse(
    db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(parityKey).extra_json,
  );
  assert.deepEqual(extraSnapEmpty, extraUpsertEmpty);
  assert.equal('labels' in extraSnapEmpty, false);
  assert.deepEqual(extraSnapEmpty.customExt, { nested: true });
  db.prepare('DELETE FROM tasks WHERE task_key = ?').run(parityKey);

  // (c) Corrupt extra_json safe hydration (`'{bad'`, `'[]'`, `{"labels":"str"}`, `{"labels":{}}`)
  const corruptCases = [
    ['pt-corrupt-tsk-091', 'tsk-091', 91, '{bad'],
    ['pt-corrupt-tsk-092', 'tsk-092', 92, '[]'],
    ['pt-corrupt-tsk-093', 'tsk-093', 93, JSON.stringify({ labels: 'str' })],
    ['pt-corrupt-tsk-094', 'tsk-094', 94, JSON.stringify({ labels: {} })],
  ];
  for (const [ck, lid, seq, badJson] of corruptCases) {
    db.prepare(
      `INSERT INTO tasks (task_key, local_id, project_seq, workspace_key, coordinator_id, title, status, extra_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(ck, lid, seq, keyA, 'conv-coord-616-a', `Corrupt ${lid}`, 'archived', badJson);
  }
  const hydratedCorrupt = queryTasksByScope(db, keyA, { includeArchived: true });
  for (const [ck] of corruptCases) {
    const found = hydratedCorrupt.find((x) => x.taskKey === ck);
    assert.ok(found, `Corrupt row ${ck} must hydrate safely`);
    assert.deepEqual(found.labels, []);
  }
  const digestHydratedCorrupt = queryArchivedTasksForDigestByScope(db, keyA);
  assert.equal(digestHydratedCorrupt.length, 4);
  for (const item of digestHydratedCorrupt) {
    assert.deepEqual(item.labels, []);
  }
  db.prepare('DELETE FROM tasks WHERE task_key LIKE ?').run('pt-corrupt-tsk-%');

  // (d) Cross-scope isolation + cache hit + cross-connection PRAGMA data_version invalidation without advancing updated_at
  const archA = (
    await manageTasks({
      action: 'create',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-616-a',
      title: 'Archived A',
      labels: ['Alpha'],
    })
  ).task;
  await manageTasks({ action: 'archive', workspacePath: repoA, coordinatorId: 'conv-coord-616-a', taskId: archA.localId });

  const archB = (
    await manageTasks({
      action: 'create',
      workspacePath: repoB,
      coordinatorId: 'conv-coord-616-b',
      title: 'Archived B',
      labels: ['Beta'],
    })
  ).task;
  await manageTasks({ action: 'archive', workspacePath: repoB, coordinatorId: 'conv-coord-616-b', taskId: archB.localId });

  const snapA0 = await syncThreads({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a' });
  const snapB0 = await syncThreads({ workspacePath: repoB, coordinatorId: 'conv-coord-616-b' });
  assert.notEqual(snapA0.archivedTasksDigest, '0:empty');
  assert.notEqual(snapB0.archivedTasksDigest, '0:empty');

  // Verify Level 1 (0 SQL), Level 2 (rawSig skip hydrate), and Level 3 (recompute on archived change)
  resetStorePerfCaches();
  const snapA0Cold = buildCachedStateSnapshot({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', compact: true });
  const cCold = getStorePerfCounters();
  assert.equal(snapA0Cold.archivedTasksDigest, snapA0.archivedTasksDigest);
  assert.equal(cCold.archivedTasksDigestRecomputes, 1);
  assert.equal(cCold.archivedTasksDigestCacheHits, 0);

  const snapA0Warm = buildCachedStateSnapshot({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', compact: true });
  const cWarm = getStorePerfCounters();
  assert.equal(snapA0Warm.archivedTasksDigest, snapA0.archivedTasksDigest);
  assert.equal(cWarm.archivedTasksDigestCacheHits, 1, 'warm poll must hit Level 1 archivedTasksDigestCache');
  assert.equal(cWarm.archivedTasksDigestRecomputes, 1);
  assert.ok(cWarm.dbQueries - cCold.dbQueries < cCold.dbQueries, 'warm poll executes fewer SQL queries than cold miss');

  // Active task edit bumps ae without changing archived tasks -> Level 2 rawSig hit skips hydrate & SHA-1 recompute
  await manageTasks({
    action: 'update',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-616-a',
    taskId: taskCust.localId,
    title: 'Custom ext task active bump',
  });
  const snapA0AfterActive = buildCachedStateSnapshot({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', compact: true });
  const cAfterActive = getStorePerfCounters();
  assert.equal(snapA0AfterActive.archivedTasksDigest, snapA0.archivedTasksDigest);
  assert.equal(cAfterActive.archivedTasksDigestRawSigHits, 1, 'active task write should hit Level 2 rawSig cache');
  assert.equal(cAfterActive.archivedTasksDigestRecomputes, 1, 'Level 2 rawSig hit must skip hydrate & recompute');

  // Mutate B -> A digest MUST remain unchanged, B digest MUST change
  await manageTasks({
    action: 'update',
    workspacePath: repoB,
    coordinatorId: 'conv-coord-616-b',
    taskId: archB.localId,
    labels: ['Beta', 'Changed'],
  });
  const snapA1 = buildCachedStateSnapshot({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', compact: true });
  const snapB1 = buildCachedStateSnapshot({ workspacePath: repoB, coordinatorId: 'conv-coord-616-b', compact: true });
  assert.equal(snapA1.archivedTasksDigest, snapA0.archivedTasksDigest);
  assert.notEqual(snapB1.archivedTasksDigest, snapB0.archivedTasksDigest);
  const cBeforeCross = getStorePerfCounters();

  // Mutate A via a second raw SQLite connection WITHOUT advancing updated_at -> PRAGMA data_version MUST invalidate cache!
  const extDb = openRawDatabase(join(env.stateDir, 'apt.db'));
  try {
    extDb.prepare('UPDATE tasks SET title = ? WHERE task_key = ?').run('Archived A Cross-Conn Edit', archA.taskKey);
  } finally {
    extDb.close();
  }
  const snapA2 = buildCachedStateSnapshot({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', compact: true });
  const cAfterCross = getStorePerfCounters();
  assert.notEqual(snapA2.archivedTasksDigest, snapA1.archivedTasksDigest, 'cross-connection edit without advancing updated_at must invalidate cached archivedTasksDigest via data_version');
  assert.equal(
    cAfterCross.archivedTasksDigestRecomputes,
    cBeforeCross.archivedTasksDigestRecomputes + 1,
    'cross-connection PRAGMA data_version invalidation must increment archivedTasksDigestRecomputes',
  );
  const snapA2Warm = buildCachedStateSnapshot({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', compact: true });
  const cAfterCrossWarm = getStorePerfCounters();
  assert.equal(snapA2Warm.archivedTasksDigest, snapA2.archivedTasksDigest);
  assert.equal(cAfterCrossWarm.archivedTasksDigestCacheHits, cAfterCross.archivedTasksDigestCacheHits + 1);
  assert.equal(cAfterCrossWarm.archivedTasksDigestRecomputes, cAfterCross.archivedTasksDigestRecomputes);

  // (e) Partial in-memory archived subset fallback: when reg.tasks has fewer archived tasks than __archivedTasksCount, fall back to DB
  const freshDb = openStoreDb(env.stateDir);
  const partialCtx = {
    __isDbScopeContext: true,
    __db: freshDb,
    __archivedTasksCount: 2,
    tasks: {
      [archA.taskKey]: { ...archA, status: 'archived', workspaceKey: keyA },
    },
  };
  const partialPayload = buildStateTasksPayload(partialCtx, keyA);
  assert.equal(partialPayload.archivedTasksDigest, snapA2.archivedTasksDigest);

  // (f) archivedOnly branch contract: must omit archivedTasksDigest rather than emitting misleading '0:empty'
  const archOnlyLive = await syncThreads({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', archivedOnly: true });
  assert.equal('archivedTasksDigest' in archOnlyLive, false);
  const archOnlyCached = buildCachedStateSnapshot({ workspacePath: repoA, coordinatorId: 'conv-coord-616-a', archivedOnly: true });
  assert.equal('archivedTasksDigest' in archOnlyCached, false);

  closeStoreDb(env.stateDir);
});

test('Issue #76 Phase 1.2 (thr-622 review V1/V4): normScope query consistency prevents cache poisoning & inWriteTx bypasses cache read/write on rollback', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-thr622-');
  const repoPath = join(env.tempRoot, 'repo-v1-v4');
  initGitRepo(repoPath);
  const normScope = normalizeKey(repoPath);

  await startMockLs(t, {
    conversations: {
      'conv-coord-622': {
        id: 'conv-coord-622',
        title: '[Coordinator] V1/V4',
        state: { runState: 'RUN_STATE_IDLE' },
        metadata: {},
      },
    },
  });
  await initCoordinator({ workspacePath: repoPath, conversationId: 'conv-coord-622' });

  const archivedTask = (
    await manageTasks({
      action: 'create',
      workspacePath: repoPath,
      coordinatorId: 'conv-coord-622',
      title: 'Archived Scope Seed',
      labels: ['V4', 'NormScope'],
    })
  ).task;
  await manageTasks({
    action: 'archive',
    workspacePath: repoPath,
    coordinatorId: 'conv-coord-622',
    taskId: archivedTask.localId,
  });

  let db = openStoreDb(env.stateDir);
  const baseline = buildCachedStateSnapshot({
    workspacePath: repoPath,
    coordinatorId: 'conv-coord-622',
    compact: true,
  });
  assert.equal(baseline.archivedTasksCount, 1);
  assert.notEqual(baseline.archivedTasksDigest, '0:empty');

  // 1. V4: Different un-canonicalized cleanScope forms sharing the same normScope must NEVER poison cache with '0:empty'
  const fileUri = pathToFileURL(repoPath).href;
  const scopeVariants = [
    `${fileUri}/`,
    fileUri,
    `${repoPath.replace(/\\/g, '/')}/`,
    repoPath.replace(/\\/g, '/'),
    ...(process.platform === 'win32'
      ? [
          `${repoPath.replace(/\//g, '\\')}\\`,
          repoPath.replace(/^[a-z]:/i, (drive) => drive.toUpperCase()),
        ]
      : []),
    repoPath,
    normScope,
  ];
  for (const variant of scopeVariants) {
    assert.equal(
      normalizeTaskScopeKey(variant),
      normScope,
      `variant "${variant}" must normalize to normScope "${normScope}"`,
    );
  }

  // Start cold with file:///.../ variant FIRST (exact cache-poisoning trigger if query used cleanScope!)
  resetStorePerfCaches();
  db = openStoreDb(env.stateDir);
  const firstVariantOut = getScopeArchivedTasksSummaryFromDb(db, env.stateDir, scopeVariants[0]);
  assert.equal(firstVariantOut.archivedTasksCount, 1);
  assert.equal(firstVariantOut.archivedTasksDigest, baseline.archivedTasksDigest);

  for (const variant of scopeVariants.slice(1)) {
    const out = getScopeArchivedTasksSummaryFromDb(db, env.stateDir, variant);
    assert.equal(out.archivedTasksCount, 1, `variant "${variant}" must not read poisoned 0 count`);
    assert.equal(
      out.archivedTasksDigest,
      baseline.archivedTasksDigest,
      `variant "${variant}" must share normScope cached digest`,
    );
  }
  const cAfterVariants = getStorePerfCounters();
  assert.equal(cAfterVariants.archivedTasksDigestRecomputes, 1);
  assert.equal(cAfterVariants.archivedTasksDigestCacheHits, scopeVariants.length - 1);

  // Also test cold start from trailing-slash variant -> canonical normScope
  resetStorePerfCaches();
  db = openStoreDb(env.stateDir);
  const slashFirst = getScopeArchivedTasksSummaryFromDb(db, env.stateDir, `${repoPath.replace(/\\/g, '/')}/`);
  assert.equal(slashFirst.archivedTasksCount, 1);
  assert.equal(slashFirst.archivedTasksDigest, baseline.archivedTasksDigest);
  const canonicalFollow = getScopeArchivedTasksSummaryFromDb(db, env.stateDir, normScope);
  assert.equal(canonicalFollow.archivedTasksCount, 1);
  assert.equal(canonicalFollow.archivedTasksDigest, baseline.archivedTasksDigest);

  // 2. V1: inWriteTx must bypass cache read & write for both tasks & threads so rollback never poisons in-memory cache
  // (a) Cold cache before write tx -> insert phantom archived task + thread, read inside tx, then rollback
  resetStorePerfCaches();
  db = openStoreDb(env.stateDir);
  assert.equal(getDbArchivedCacheStamp(db, env.stateDir).inWriteTx, false);
  assert.throws(
    () =>
      runInWriteTransaction(
        db,
        (txDb) => {
          assert.equal(getDbArchivedCacheStamp(txDb, env.stateDir).inWriteTx, true);
          upsertTaskInDb(txDb, `${normScope}::tsk-991`, {
            taskKey: `${normScope}::tsk-991`,
            localId: 'tsk-991',
            projectSeq: 991,
            workspaceKey: normScope,
            projectId: '',
            coordinatorId: 'conv-coord-622',
            title: 'Phantom Uncommitted Task',
            status: 'archived',
            labels: ['Phantom'],
            createdAt: '2026-04-12T00:00:00.000Z',
            updatedAt: '2026-04-12T00:00:00.000Z',
            archivedAt: '2026-04-12T00:00:00.000Z',
          });
          upsertThreadInDb(txDb, {
            threadId: 'thr-991-phantom',
            workspaceKey: normScope,
            coordinatorId: 'conv-coord-622',
            title: 'Phantom Uncommitted Thread',
            archived: true,
          });
          const inTxTaskSum = getScopeArchivedTasksSummaryFromDb(txDb, env.stateDir, repoPath);
          assert.equal(inTxTaskSum.archivedTasksCount, 2, 'in-tx read sees uncommitted archived task live');
          assert.notEqual(inTxTaskSum.archivedTasksDigest, baseline.archivedTasksDigest);
          const inTxSnap = buildCachedStateSnapshot({
            workspacePath: repoPath,
            coordinatorId: 'conv-coord-622',
            compact: true,
          });
          assert.equal(inTxSnap.archivedTasksCount, 2);
          assert.equal(inTxSnap.archivedCount, 1, 'in-tx read sees uncommitted archived thread live');
          throw new Error('intentional rollback after in-tx archived read');
        },
        { maxRetries: 0 },
      ),
    /intentional rollback/,
  );

  assert.equal(getDbArchivedCacheStamp(db, env.stateDir).inWriteTx, false);
  const countersAfterColdRollback = getStorePerfCounters();
  assert.equal(
    countersAfterColdRollback.archivedTasksDigestCacheHits,
    0,
    'inWriteTx must bypass cache read',
  );
  assert.equal(
    countersAfterColdRollback.archivedTasksDigestRecomputes,
    0,
    'inWriteTx must bypass cache population so cold cache remains unpopulated on rollback',
  );

  const afterColdRollbackSum = getScopeArchivedTasksSummaryFromDb(db, env.stateDir, repoPath);
  assert.equal(afterColdRollbackSum.archivedTasksCount, 1, 'rollback must revert uncommitted archived task');
  assert.equal(afterColdRollbackSum.archivedTasksDigest, baseline.archivedTasksDigest);
  const afterColdRollbackSnap = buildCachedStateSnapshot({
    workspacePath: repoPath,
    coordinatorId: 'conv-coord-622',
    compact: true,
  });
  assert.equal(afterColdRollbackSnap.archivedTasksCount, 1);
  assert.equal(afterColdRollbackSnap.archivedCount, 0, 'rollback must revert uncommitted archived thread');
  assert.equal(afterColdRollbackSnap.archivedDigest, '0:empty');

  // (b) Warm cache before write tx -> inside tx reads live count 2 (not stale warm count 1), after rollback reads true count 1
  const warmBeforeTx = getScopeArchivedTasksSummaryFromDb(db, env.stateDir, repoPath);
  assert.equal(warmBeforeTx.archivedTasksCount, 1);
  assert.throws(
    () =>
      runInWriteTransaction(
        db,
        (txDb) => {
          upsertTaskInDb(txDb, `${normScope}::tsk-992`, {
            taskKey: `${normScope}::tsk-992`,
            localId: 'tsk-992',
            projectSeq: 992,
            workspaceKey: normScope,
            projectId: '',
            coordinatorId: 'conv-coord-622',
            title: 'Second Phantom Task',
            status: 'archived',
            labels: ['Phantom2'],
            createdAt: '2026-04-12T00:00:00.000Z',
            updatedAt: '2026-04-12T00:00:00.000Z',
            archivedAt: '2026-04-12T00:00:00.000Z',
          });
          upsertThreadInDb(txDb, {
            threadId: 'thr-992-phantom',
            workspaceKey: normScope,
            coordinatorId: 'conv-coord-622',
            title: 'Second Phantom Thread',
            archived: true,
          });
          const liveInTx = getScopeArchivedTasksSummaryFromDb(txDb, env.stateDir, repoPath);
          assert.equal(liveInTx.archivedTasksCount, 2, 'warm cache must be bypassed inside write tx');
          const liveInTxSnap = buildCachedStateSnapshot({
            workspacePath: repoPath,
            coordinatorId: 'conv-coord-622',
            compact: true,
          });
          assert.equal(liveInTxSnap.archivedCount, 1, 'archivedDigestCache warm entry must be bypassed inside write tx');
          throw new Error('intentional rollback over warm cache');
        },
        { maxRetries: 0 },
      ),
    /intentional rollback over warm cache/,
  );

  const afterWarmRollbackSum = getScopeArchivedTasksSummaryFromDb(db, env.stateDir, repoPath);
  assert.equal(afterWarmRollbackSum.archivedTasksCount, 1);
  assert.equal(afterWarmRollbackSum.archivedTasksDigest, baseline.archivedTasksDigest);
  const afterWarmRollbackSnap = buildCachedStateSnapshot({
    workspacePath: repoPath,
    coordinatorId: 'conv-coord-622',
    compact: true,
  });
  assert.equal(afterWarmRollbackSnap.archivedTasksCount, 1);
  assert.equal(afterWarmRollbackSnap.archivedCount, 0);
  assert.equal(afterWarmRollbackSnap.archivedDigest, '0:empty');

  closeStoreDb(env.stateDir);
});
