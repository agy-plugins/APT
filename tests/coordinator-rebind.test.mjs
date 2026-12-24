import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  claimCompletionSyncLocksInDb,
  openStoreDb,
  queryCompletionSyncLocksByThread,
} from '../lib/db.mjs';
import { createConversation, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  addDecision,
  archiveThread,
  cleanupThreadWorktree,
  createAndRebindCoordinator,
  dismissDecision,
  dispatchThread,
  getEffectiveSettings,
  initCoordinator,
  isValidConversationIdFormat,
  listCoordinatorCandidates,
  loadRegistry,
  markThreadRead,
  normalizeKey,
  rebindCoordinator,
  resolveDecision,
  resolveDefaultDispatchModel,
  resolveProjectScope,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
  updateProjectMemory,
} from '../lib/store.mjs';

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createTempEnv(t, prefix = 'pt-rebind-') {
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
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetModelConfigCache();

  t.after(() => {
    resetModelConfigCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function writeTranscript(appDataDir, convId, steps) {
  const txDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  const txPath = join(txDir, 'transcript.jsonl');
  writeFileSync(txPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  return txPath;
}

function createMockAgentApi(dir, name = 'agentapi', { extraScript = '' } = {}) {
  const logFile = join(dir, `${name}-calls.jsonl`);
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(
    scriptPath,
    [
      'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), projectId: process.env.ANTIGRAVITY_PROJECT_ID || "" }) + "\\n");`,
      extraScript,
      'process.stdout.write(JSON.stringify({ response: { sendMessage: { ok: true } } }));',
    ]
      .filter(Boolean)
      .join('\n'),
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return { exePath: cmdPath, logFile };
  }
  const shPath = join(dir, name);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return { exePath: shPath, logFile };
}

function runHook(event, payload, env) {
  const res = spawnSync(process.execPath, ['scripts/hook-handler.mjs', event], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    }),
    input: JSON.stringify({ hookEventName: event, ...payload }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim() || '{}');
}

function startMockLs(
  t,
  {
    generatorMetadataByCascade = new Map(),
    conversations = [],
    strictConversations = false,
    onGetConversation = null,
  } = {},
) {
  const updatedConversations = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              {
                label: 'Gemini 4 Hydrogen (XHigh)',
                modelId: 'gemini-4-hydrogen-xhigh',
                modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
              },
              {
                label: 'Gemini 4 Neon (Low)',
                modelId: 'gemini-4-neon-low',
                modelOrAlias: { model: 'MODEL_PLACEHOLDER_M534' },
              },
            ],
            defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' } },
          }),
        );
        return;
      }
      if (
        req.url ===
        '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata'
      ) {
        const entry = generatorMetadataByCascade.get(payload.cascadeId);
        res.end(JSON.stringify({ generatorMetadata: Array.isArray(entry) ? entry : [] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        updatedConversations.push(payload);
        res.end(JSON.stringify({}));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (typeof onGetConversation === 'function') {
          onGetConversation(payload);
        }
        const hit = conversations.find((c) => c.id === payload.conversationId);
        if (!hit && strictConversations) {
          res.statusCode = 404;
          res.end(JSON.stringify({ code: 'not_found', message: 'conversation not found' }));
          return;
        }
        res.end(
          JSON.stringify({
            conversation: hit || {
              id: payload.conversationId,
              state: { runState: 'RUN_STATE_IDLE' },
            },
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.end(JSON.stringify({ conversations }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-rebind-test';
      t.after(() => new Promise((r) => server.close(r)));
      resolveListen({ port, updatedConversations, generatorMetadataByCascade });
    });
  });
}

function extractFunctionSource(source, fnName) {
  const start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `${fnName} must exist in sidecars/threads/app.js`);
  const actualStart = source.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Could not find body brace for ${fnName}`);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(actualStart, i + 1);
    }
  }
  throw new Error(`Could not find closing brace for ${fnName}`);
}

test('P0-1 & core rebind: migrates active threads, uses independent baseline ONLY for stale IDLE threads (never mutating delivery markers), preserves recent/claimed completions, migrates legacy threads, and caps retired history', async (t) => {
  const { tempRoot, appDataDir, stateDir } = createTempEnv(t, 'pt-rebind-core-');
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const recentIso = new Date(Date.now() - 5000).toISOString();
  const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  writeTranscript(appDataDir, 'conv-w-001', [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Running task</USER_REQUEST>' },
  ]);
  writeTranscript(appDataDir, 'conv-w-002', [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Old task</USER_REQUEST>' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: '### 线程总结\n早已完成的历史任务。' },
  ]);
  writeTranscript(appDataDir, 'conv-w-005', [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Recent task</USER_REQUEST>' },
    { step_index: 4, type: 'PLANNER_RESPONSE', content: '### 线程总结\n刚刚完成、等待投递的任务。' },
  ]);
  writeTranscript(appDataDir, 'conv-w-006', [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Claimed task</USER_REQUEST>' },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### 线程总结\n已有活跃 claim 锁的线程。' },
  ]);

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-coord-a-old',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] RepoA',
    directiveVersion: 13,
    lastStepCount: 15,
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'conv-coord-b',
    workspacePath: repoB,
    repoRoot: repoB,
    title: '[Coordinator] RepoB',
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    conversationId: 'conv-w-001',
    coordinatorId: 'conv-coord-a-old',
    workspaceKey: keyA,
    title: '正在运行的任务',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    lastCompletedAt: '',
    notifiedCoordinatorAt: '',
    createdAt: staleIso,
    updatedAt: recentIso,
  };
  reg.threads['thr-002'] = {
    threadId: 'thr-002',
    conversationId: 'conv-w-002',
    coordinatorId: 'conv-coord-a-old',
    workspaceKey: keyA,
    title: '切换前早已完成未推送的历史任务',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastSummary: '早已完成的历史任务。',
    lastCompletedAt: staleIso,
    notifiedCoordinatorAt: '',
    pushedToCoordinatorAt: '',
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  reg.threads['thr-003'] = {
    threadId: 'thr-003',
    conversationId: 'conv-w-003',
    coordinatorId: 'conv-coord-a-old',
    workspaceKey: keyA,
    title: '已归档历史线程',
    runState: 'RUN_STATE_IDLE',
    archived: true,
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  reg.threads['thr-004'] = {
    threadId: 'thr-004',
    conversationId: 'conv-w-004',
    coordinatorId: 'conv-coord-b',
    workspaceKey: keyB,
    title: '其他项目活跃线程',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  reg.threads['thr-005'] = {
    threadId: 'thr-005',
    conversationId: 'conv-w-005',
    coordinatorId: 'conv-coord-a-old',
    workspaceKey: keyA,
    title: '5秒前刚刚完成的未投递任务',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastSummary: '刚刚完成、等待投递的任务。',
    lastCompletedAt: recentIso,
    notifiedCoordinatorAt: '',
    pushedToCoordinatorAt: '',
    createdAt: staleIso,
    updatedAt: recentIso,
  };
  reg.threads['thr-006'] = {
    threadId: 'thr-006',
    conversationId: 'conv-w-006',
    coordinatorId: 'conv-coord-a-old',
    workspaceKey: keyA,
    title: '持有活跃 claim 锁的线程',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastSummary: '已有活跃 claim 锁的线程。',
    lastCompletedAt: staleIso,
    notifiedCoordinatorAt: '',
    pushedToCoordinatorAt: '',
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  reg.threads['thr-007'] = {
    threadId: 'thr-007',
    conversationId: 'conv-w-007',
    coordinatorId: 'conv-coord-a-old',
    workspaceKey: '', // legacy thread missing workspaceKey
    title: '缺少 workspaceKey 的旧活跃线程',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    createdAt: staleIso,
    updatedAt: recentIso,
  };
  saveRegistry(reg);

  // Seed active SQLite sync_claim lock for thr-006 in in_flight_locks
  const claimSeedRes = claimCompletionSyncLocksInDb(openStoreDb(), {
    keys: ['thr-006:step:2'],
    threadId: 'thr-006',
    stepIndex: 2,
    ownerPid: process.pid,
    claimToken: 'tok-rebind-thr006',
    nowMs: Date.now(),
    ttlMs: 30_000,
  });
  assert.equal(claimSeedRes.claimed, true);

  const decA = addDecision({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a-old',
    threadId: 'thr-001',
    title: '确认是否合入？',
  });

  // 1. Reject binding a registered Worker Thread as Coordinator
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-w-001' }),
    /Cannot bind Worker Thread/,
  );

  // 2. Reject binding another project's active Coordinator
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-coord-b' }),
    /already bound as the Coordinator for another project/,
  );

  // 3. Rebind RepoA from conv-coord-a-old -> conv-coord-a-new
  const res = await rebindCoordinator({
    workspacePath: repoA,
    newCoordinatorId: 'conv-coord-a-new',
  });
  assert.equal(res.ok, true);
  assert.equal(res.unchanged, false);
  assert.equal(res.previousCoordinatorId, 'conv-coord-a-old');
  assert.equal(res.coordinatorId, 'conv-coord-a-new');
  assert.deepEqual(res.retiredCoordinatorIds, ['conv-coord-a-old']);
  assert.deepEqual(
    [...res.migratedThreadIds].sort(),
    ['thr-001', 'thr-002', 'thr-005', 'thr-006', 'thr-007'],
  );
  assert.equal(res.migratedCount, 5);
  // ONLY thr-002 (genuinely stale IDLE without active claim) gets suppressed baseline
  assert.deepEqual(res.suppressedAvalancheThreadIds, ['thr-002']);

  const after = loadRegistry();
  assert.equal(after.coordinators[keyA].conversationId, 'conv-coord-a-new');
  assert.deepEqual(after.coordinators[keyA].retiredCoordinatorIds, ['conv-coord-a-old']);
  assert.equal(after.coordinators[keyA].directiveVersion, undefined);
  assert.equal(after.coordinators[keyA].rebindSeq, 1);

  // P0-1 invariant: thr-002 gets independent reboundBaseline* ONLY — NEVER mutates delivery markers!
  assert.equal(after.threads['thr-002'].coordinatorId, 'conv-coord-a-new');
  assert.equal(after.threads['thr-002'].lastSyncedStepIndex, undefined);
  assert.equal(after.threads['thr-002'].notifiedCoordinatorAt || '', '');
  assert.equal(after.threads['thr-002'].pushedToCoordinatorAt || '', '');
  assert.equal(after.threads['thr-002'].reboundBaselineStepIndex, 3);
  assert.ok(after.threads['thr-002'].reboundBaselineAt);

  // Recent IDLE thread (thr-005) & active-claim thread (thr-006) & running threads (thr-001, thr-007): NO baseline suppression
  for (const tid of ['thr-001', 'thr-005', 'thr-006', 'thr-007']) {
    assert.equal(after.threads[tid].coordinatorId, 'conv-coord-a-new');
    assert.equal(after.threads[tid].reboundBaselineStepIndex, undefined);
    assert.equal(after.threads[tid].reboundBaselineAt, undefined);
    assert.equal(after.threads[tid].notifiedCoordinatorAt || '', '');
  }

  // Archived thread & other project thread strictly untouched
  assert.equal(after.threads['thr-003'].coordinatorId, 'conv-coord-a-old');
  assert.equal(after.threads['thr-004'].coordinatorId, 'conv-coord-b');
  assert.equal(after.coordinators[keyB].conversationId, 'conv-coord-b');

  // Pending explicit decision in RepoA updated to new coordinator
  assert.equal(after.decisions[decA.id].coordinatorId, 'conv-coord-a-new');

  // 4. Rebinding to same coordinator with nothing left to migrate reports unchanged: true
  const sameRes = await rebindCoordinator({
    workspacePath: repoA,
    newCoordinatorId: 'conv-coord-a-new',
  });
  assert.equal(sameRes.unchanged, true);
  assert.equal(sameRes.migratedCount, 0);

  // 5. Explicit switch-back A -> B -> A removes A from retired and retires B
  const backRes = await rebindCoordinator({
    workspacePath: repoA,
    newCoordinatorId: 'conv-coord-a-old',
  });
  assert.equal(backRes.coordinatorId, 'conv-coord-a-old');
  assert.deepEqual(backRes.retiredCoordinatorIds, ['conv-coord-a-new']);
  assert.equal(loadRegistry().coordinators[keyA].rebindSeq, 2);

  // 6. retiredCoordinatorIds is capped at 50 entries
  for (let i = 1; i <= 55; i++) {
    await rebindCoordinator({
      workspacePath: repoA,
      newCoordinatorId: `conv-coord-cap-${i}`,
    });
  }
  const cappedCoord = loadRegistry().coordinators[keyA];
  assert.equal(cappedCoord.conversationId, 'conv-coord-cap-55');
  assert.equal(cappedCoord.retiredCoordinatorIds.length, 50);
  assert.equal(cappedCoord.retiredCoordinatorIds.includes('conv-coord-cap-54'), true);
  assert.equal(cappedCoord.retiredCoordinatorIds.includes('conv-coord-cap-55'), false);
});

test('P1-2 & conv: scope: initCoordinator rejects retired hijack while rebindCoordinator allows switch-back, and standalone conv: scope rebinds cleanly', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-rebind-init-conv-');
  const repoA = join(tempRoot, 'coord-repo');
  mkdirSync(repoA, { recursive: true });
  const keyA = normalizeKey(repoA);

  await initCoordinator({ workspacePath: repoA, conversationId: 'conv-init-1' });
  const reg = loadRegistry();
  reg.threads['thr-010'] = {
    threadId: 'thr-010',
    conversationId: 'conv-wt-010',
    coordinatorId: 'conv-init-1',
    workspaceKey: keyA,
    title: 'Active thread before /coord',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  reg.threads['thr-011'] = {
    threadId: 'thr-011',
    conversationId: 'conv-wt-011',
    coordinatorId: 'conv-init-1',
    workspaceKey: keyA,
    title: 'Archived thread before /coord',
    runState: 'RUN_STATE_IDLE',
    archived: true,
  };
  saveRegistry(reg);

  // User runs /coord in a fresh session for the same repository
  const nextCoord = await initCoordinator({ workspacePath: repoA, conversationId: 'conv-init-2' });
  assert.equal(nextCoord.conversationId, 'conv-init-2');
  assert.deepEqual(nextCoord.retiredCoordinatorIds, ['conv-init-1']);
  const afterInit = loadRegistry();
  assert.equal(afterInit.threads['thr-010'].coordinatorId, 'conv-init-2');
  assert.equal(afterInit.threads['thr-011'].coordinatorId, 'conv-init-1');

  // P1-2: initCoordinator (/coord) in the retired session MUST be rejected (no silent hijack!)
  await assert.rejects(
    () => initCoordinator({ workspacePath: repoA, conversationId: 'conv-init-1' }),
    /has been retired/,
  );
  assert.equal(loadRegistry().coordinators[keyA].conversationId, 'conv-init-2');

  // Whereas explicit rebindCoordinator CAN switch back to conv-init-1
  const explicitBack = await rebindCoordinator({
    workspacePath: repoA,
    newCoordinatorId: 'conv-init-1',
  });
  assert.equal(explicitBack.coordinatorId, 'conv-init-1');
  assert.deepEqual(explicitBack.retiredCoordinatorIds, ['conv-init-2']);

  // Workspace-less conv: scope rebinding
  await initCoordinator({ conversationId: 'conv-solo-old', title: 'Solo Project' });
  const regSolo = loadRegistry();
  assert.ok(regSolo.coordinators['conv:conv-solo-old']);
  regSolo.threads['thr-020'] = {
    threadId: 'thr-020',
    conversationId: 'conv-solo-worker-active',
    coordinatorId: 'conv-solo-old',
    workspaceKey: 'conv:conv-solo-old',
    title: 'Solo active thread',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  regSolo.threads['thr-021'] = {
    threadId: 'thr-021',
    conversationId: 'conv-solo-worker-archived',
    coordinatorId: 'conv-solo-old',
    workspaceKey: 'conv:conv-solo-old',
    title: 'Solo archived thread',
    runState: 'RUN_STATE_IDLE',
    archived: true,
  };
  saveRegistry(regSolo);

  const soloRebind = await rebindCoordinator({
    coordinatorId: 'conv-solo-old',
    newCoordinatorId: 'conv-solo-new',
  });
  assert.equal(soloRebind.ok, true);
  assert.equal(soloRebind.scopeKey, 'conv:conv-solo-old');
  assert.equal(soloRebind.coordinatorId, 'conv-solo-new');
  assert.deepEqual(soloRebind.retiredCoordinatorIds, ['conv-solo-old']);
  assert.deepEqual(soloRebind.migratedThreadIds, ['thr-020']);

  const afterSolo = loadRegistry();
  assert.equal(afterSolo.threads['thr-020'].coordinatorId, 'conv-solo-new');
  assert.equal(afterSolo.threads['thr-021'].coordinatorId, 'conv-solo-old');

  const resolvedNewScope = await resolveProjectScope({ conversationId: 'conv-solo-new' });
  assert.equal(resolvedNewScope.scopeKey, 'conv:conv-solo-old');
  const soloSnap = await syncThreads({ conversationId: 'conv-solo-new', includeArchived: true });
  assert.equal(soloSnap.coordinator?.conversationId, 'conv-solo-new');
  assert.deepEqual(
    soloSnap.threads.map((x) => x.threadId).sort(),
    ['thr-020', 'thr-021'],
  );
});

test('concurrent syncThreads, markThreadRead (including concurrent RUN_STATE_RUNNING restart), and archiveThread preserve rebind integrity', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-rebind-race-');
  const repoA = join(tempRoot, 'race-repo');
  mkdirSync(repoA, { recursive: true });
  const keyA = normalizeKey(repoA);

  let triggerConcurrentRestart = false;
  await startMockLs(t, {
    conversations: [
      {
        id: 'conv-race-w30',
        state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-28T01:05:00Z' },
      },
      {
        id: 'conv-race-new',
        metadata: { projectId: 'proj-race' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
    ],
    onGetConversation(payload) {
      if (triggerConcurrentRestart && payload.conversationId === 'conv-race-w30') {
        triggerConcurrentRestart = false;
        const fresh = loadRegistry();
        fresh.threads['thr-030'].runState = 'RUN_STATE_RUNNING';
        fresh.threads['thr-030'].updatedAt = new Date(Date.now() + 2000).toISOString();
        saveRegistry(fresh);
      }
    },
  });

  const seed = loadRegistry();
  seed.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-race-old',
    projectId: 'proj-race',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] Race',
    updatedAt: '2026-11-28T01:00:00Z',
  };
  seed.threads['thr-030'] = {
    threadId: 'thr-030',
    conversationId: 'conv-race-w30',
    coordinatorId: 'conv-race-old',
    workspaceKey: keyA,
    title: 'Active worker 30',
    runState: 'RUN_STATE_IDLE',
    lastCompletedAt: '2026-11-28T01:05:00Z',
    updatedAt: '2026-11-28T01:05:00Z',
    archived: false,
  };
  seed.threads['thr-031'] = {
    threadId: 'thr-031',
    conversationId: 'conv-race-w31',
    coordinatorId: 'conv-race-old',
    workspaceKey: keyA,
    title: 'Archive worker 31',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(seed);

  await rebindCoordinator({
    workspacePath: repoA,
    newCoordinatorId: 'conv-race-new',
  });

  // SQLite syncThreads() immediately after rebind must preserve coordinatorId and retiredCoordinatorIds
  await syncThreads({ workspacePath: repoA, coordinatorId: 'conv-race-new' });

  let current = loadRegistry();
  assert.equal(current.coordinators[keyA].conversationId, 'conv-race-new');
  assert.deepEqual(current.coordinators[keyA].retiredCoordinatorIds, ['conv-race-old']);
  assert.equal(current.threads['thr-030'].coordinatorId, 'conv-race-new');
  assert.equal(current.threads['thr-031'].coordinatorId, 'conv-race-new');

  // Simulate turn-1 finishing in LS while turn-2 concurrently restarts thr-030 to RUN_STATE_RUNNING
  const beforeRead = loadRegistry();
  beforeRead.threads['thr-030'].runState = 'RUN_STATE_RUNNING';
  beforeRead.threads['thr-030'].updatedAt = '2026-11-28T01:05:00Z';
  saveRegistry(beforeRead);

  triggerConcurrentRestart = true;
  await markThreadRead({ threadId: 'thr-030' });
  await archiveThread('thr-031', { removeWorktree: false });

  current = loadRegistry();
  assert.equal(triggerConcurrentRestart, false, 'onGetConversation must have fired to simulate race');
  assert.equal(current.coordinators[keyA].conversationId, 'conv-race-new');
  assert.equal(current.threads['thr-030'].coordinatorId, 'conv-race-new');
  assert.equal(
    current.threads['thr-030'].runState,
    'RUN_STATE_RUNNING',
    'markThreadRead must not overwrite concurrently restarted RUN_STATE_RUNNING with stale RUN_STATE_IDLE',
  );
  assert.ok(current.threads['thr-030'].viewedAt);
  assert.equal(current.threads['thr-031'].archived, true);
  assert.equal(current.threads['thr-031'].coordinatorId, 'conv-race-new');
});

test('P0-1 & P1-1 syncCompletionToCoordinator: suppresses stale baseline, delivers recent IDLE & follow-up turns, and handles mid-delivery rebind without dropping callback', async (t) => {
  const { tempRoot, appDataDir, stateDir } = createTempEnv(t, 'pt-rebind-sync-');
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:59997';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-sync';

  const repoA = join(tempRoot, 'sync-repo');
  mkdirSync(repoA, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoA });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoA });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoA });
  writeFileSync(join(repoA, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'a.txt'], { cwd: repoA });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoA });

  const keyA = normalizeKey(repoA);
  const storeUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href;
  const triggerFile = join(tempRoot, 'trigger-mid-delivery-rebind.flag');

  // Mock agentapi that simulates a concurrent coordinator rebind DURING delivery when triggerFile exists
  const midDeliveryRebindCode = `
    if (existsSync(${JSON.stringify(triggerFile)})) {
      const { mutateRegistry } = await import(${JSON.stringify(storeUrl)});
      mutateRegistry((r) => {
        const c = r.coordinators[${JSON.stringify(keyA)}];
        if (c && c.conversationId === "conv-sync-coord-new") {
          c.retiredCoordinatorIds = [...(c.retiredCoordinatorIds || []), "conv-sync-coord-new"];
          c.conversationId = "conv-sync-coord-v3";
          c.rebindSeq = (Number(c.rebindSeq) || 0) + 1;
          if (r.threads["thr-044"]) {
            r.threads["thr-044"].coordinatorId = "conv-sync-coord-v3";
          }
        }
      });
    }
  `;
  const mockApi = createMockAgentApi(tempRoot, 'agentapi', { extraScript: midDeliveryRebindCode });
  process.env.ANTIGRAVITY_AGENTAPI_EXE = mockApi.exePath;

  const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recentIso = new Date(Date.now() - 4000).toISOString();

  writeTranscript(appDataDir, 'conv-sync-idle', [
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### 线程总结\n旧轮次已完成。' },
  ]);
  writeTranscript(appDataDir, 'conv-sync-recent', [
    { step_index: 3, type: 'PLANNER_RESPONSE', content: '### 线程总结\n4秒前刚完成的待投递结论。' },
  ]);
  writeTranscript(appDataDir, 'conv-sync-run', [
    { step_index: 4, type: 'PLANNER_RESPONSE', content: '### 线程总结\n运行中任务刚刚完成。' },
  ]);
  writeTranscript(appDataDir, 'conv-sync-inflight', [
    { step_index: 5, type: 'PLANNER_RESPONSE', content: '### 线程总结\n投递中换绑的线程结论。' },
  ]);

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-sync-coord-old',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] SyncRepo',
  };
  reg.threads['thr-040'] = {
    threadId: 'thr-040',
    conversationId: 'conv-sync-idle',
    coordinatorId: 'conv-sync-coord-old',
    workspaceKey: keyA,
    title: '历史陈旧 IDLE 线程',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastCompletedAt: staleIso,
    updatedAt: staleIso,
    notifiedCoordinatorAt: '',
    pushedToCoordinatorAt: '',
  };
  reg.threads['thr-043'] = {
    threadId: 'thr-043',
    conversationId: 'conv-sync-recent',
    coordinatorId: 'conv-sync-coord-old',
    workspaceKey: keyA,
    title: '刚刚完成的 IDLE 线程',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastCompletedAt: recentIso,
    updatedAt: recentIso,
    notifiedCoordinatorAt: '',
    pushedToCoordinatorAt: '',
  };
  reg.threads['thr-041'] = {
    threadId: 'thr-041',
    conversationId: 'conv-sync-run',
    coordinatorId: 'conv-sync-coord-old',
    workspaceKey: keyA,
    worktreePath: repoA,
    repoRoot: repoA,
    title: '运行中线程',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  reg.threads['thr-044'] = {
    threadId: 'thr-044',
    conversationId: 'conv-sync-inflight',
    coordinatorId: 'conv-sync-coord-old',
    workspaceKey: keyA,
    title: '投递窗口内换绑线程',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  saveRegistry(reg);

  // Rebind coordinator old -> new
  await rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-sync-coord-new' });

  // 1. Stale historical IDLE thread (>2 min old) is suppressed by independent baseline WITHOUT touching delivery markers
  const staleRes = await syncCompletionToCoordinator({ threadId: 'thr-040', force: false });
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.synced, false);
  assert.equal(staleRes.reason, 'suppressed_by_rebind_baseline');
  assert.equal(existsSync(mockApi.logFile), false);
  assert.equal(loadRegistry().threads['thr-040'].lastSyncedStepIndex, undefined);

  // 2. P0-1: Recently completed IDLE thread (within 120s grace window) is NOT swallowed -> delivers to conv-sync-coord-new!
  const recentRes = await syncCompletionToCoordinator({ threadId: 'thr-043', force: false });
  assert.equal(recentRes.ok, true);
  assert.equal(recentRes.synced, true);
  assert.equal(recentRes.coordinatorId, 'conv-sync-coord-new');

  // 3. Running thread finishes -> delivers to conv-sync-coord-new
  const runRes = await syncCompletionToCoordinator({ threadId: 'thr-041', force: false });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.synced, true);
  assert.equal(runRes.coordinatorId, 'conv-sync-coord-new');

  // 4. Historical IDLE thread runs a NEW follow-up turn (step_index 7 > baseline 2) -> delivers cleanly
  writeTranscript(appDataDir, 'conv-sync-idle', [
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### 线程总结\n旧轮次已完成。' },
    { step_index: 6, type: 'USER_INPUT', content: '<USER_REQUEST>继续补充校验</USER_REQUEST>' },
    { step_index: 7, type: 'PLANNER_RESPONSE', content: '### 线程总结\n已补充新轮次校验。' },
  ]);
  const nextTurnRes = await syncCompletionToCoordinator({ threadId: 'thr-040', force: false });
  assert.equal(nextTurnRes.ok, true);
  assert.equal(nextTurnRes.synced, true);
  assert.equal(nextTurnRes.coordinatorId, 'conv-sync-coord-new');

  // 5. P1-1: Mid-delivery rebind (conv-sync-coord-new -> conv-sync-coord-v3 while agentapi is running)
  writeFileSync(triggerFile, '1', 'utf8');
  const midDeliveryRes = await syncCompletionToCoordinator({ threadId: 'thr-044', force: false });
  assert.equal(midDeliveryRes.ok, false);
  assert.equal(midDeliveryRes.synced, false);
  assert.equal(midDeliveryRes.reason, 'coordinator_rebound_during_delivery');
  assert.equal(midDeliveryRes.deliveredCoordinatorId, 'conv-sync-coord-new');
  assert.equal(midDeliveryRes.coordinatorId, 'conv-sync-coord-v3');

  // Delivery markers MUST NOT be written and SQLite sync_claim locks MUST be released (zero .claim files)!
  const afterMid = loadRegistry();
  assert.equal(afterMid.threads['thr-044'].lastSyncedStepIndex, undefined);
  assert.equal(afterMid.threads['thr-044'].notifiedCoordinatorAt || '', '');
  assert.equal(afterMid.threads['thr-044'].pushedToCoordinatorAt || '', '');
  const activeSqlLocks = queryCompletionSyncLocksByThread(openStoreDb(), 'thr-044').filter(
    (r) => r.state === 'active',
  );
  assert.deepEqual(activeSqlLocks, [], 'SQLite sync_claim locks must be released after mid-delivery rebind');
  const claimsDir = join(stateDir, 'sync-claims');
  const remainingThr044Claims = existsSync(claimsDir)
    ? readdirSync(claimsDir).filter((f) => f.startsWith('thr-044-'))
    : [];
  assert.deepEqual(remainingThr044Claims, [], 'Stage 2 must not leave .claim files on disk');

  // Retry immediately delivers cleanly to conv-sync-coord-v3 and persists markers
  rmSync(triggerFile, { force: true });
  const retryRes = await syncCompletionToCoordinator({ threadId: 'thr-044', force: false });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.synced, true);
  assert.equal(retryRes.coordinatorId, 'conv-sync-coord-v3');
  const afterRetry = loadRegistry();
  assert.equal(afterRetry.threads['thr-044'].lastSyncedStepIndex, 5);
  assert.ok(afterRetry.threads['thr-044'].notifiedCoordinatorAt);

  const deliveries = readFileSync(mockApi.logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(deliveries.length, 5);
  assert.equal(deliveries[4].argv.includes('conv-sync-coord-v3'), true);
});

test('P1-2 & P0-1 hook-handler PreInvocation: blocks /coord hijack in retired session, protects retired coordinator, suppresses stale IDLE, and still surfaces recent IDLE completion', async (t) => {
  const env = createTempEnv(t, 'pt-rebind-hook-');
  const repoA = join(env.tempRoot, 'hook-rebind-repo');
  mkdirSync(repoA, { recursive: true });
  const keyA = normalizeKey(repoA);

  const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recentIso = new Date(Date.now() - 5000).toISOString();

  writeTranscript(env.appDataDir, 'conv-hook-stale', [
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### 线程总结\n早已完成的历史结论。' },
  ]);
  writeTranscript(env.appDataDir, 'conv-hook-recent', [
    { step_index: 3, type: 'PLANNER_RESPONSE', content: '### 线程总结\n5秒前刚完成的新结论。' },
  ]);

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-hook-old',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] HookRepo',
    directiveVersion: 13,
    lastStepCount: 10,
  };
  reg.threads['thr-050'] = {
    threadId: 'thr-050',
    conversationId: 'conv-hook-stale',
    coordinatorId: 'conv-hook-old',
    workspaceKey: keyA,
    title: '陈旧历史完成线程',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastSummary: '早已完成的历史结论。',
    lastCompletedAt: staleIso,
    updatedAt: staleIso,
    notifiedCoordinatorAt: '',
    pushedToCoordinatorAt: '',
  };
  reg.threads['thr-051'] = {
    threadId: 'thr-051',
    conversationId: 'conv-hook-recent',
    coordinatorId: 'conv-hook-old',
    workspaceKey: keyA,
    title: '刚刚完成的待汇报线程',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastSummary: '5秒前刚完成的新结论。',
    lastCompletedAt: recentIso,
    updatedAt: recentIso,
    notifiedCoordinatorAt: '',
    pushedToCoordinatorAt: '',
  };
  saveRegistry(reg);

  await rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-hook-new' });

  // 1. Old retired coordinator receives concise retirement notice (NOT standing protocol)
  const oldTurn1 = runHook(
    'PreInvocation',
    { conversationId: 'conv-hook-old', initialNumSteps: 12, lastUserInput: '<USER_REQUEST>继续派发任务</USER_REQUEST>' },
    env,
  );
  const oldMsg1 = oldTurn1?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(oldMsg1, /Project Coordinator Retired/);
  assert.match(oldMsg1, /conversation:\/\/conv-hook-new/);
  assert.match(oldMsg1, /Do NOT call `dispatch_thread`/);
  assert.doesNotMatch(oldMsg1, /Project Coordinator Standing Protocol/);

  // 2. Subsequent normal turn on retired coordinator stays quiet
  const oldTurn2 = runHook(
    'PreInvocation',
    { conversationId: 'conv-hook-old', initialNumSteps: 14, lastUserInput: '<USER_REQUEST>再问一句</USER_REQUEST>' },
    env,
  );
  assert.deepEqual(oldTurn2, {});

  // 3. P1-2: Typing `/coord` in retired session MUST NOT hijack ownership and MUST re-inject retirement notice
  const oldSlashCoord = runHook(
    'PreInvocation',
    {
      conversationId: 'conv-hook-old',
      workspacePath: repoA,
      initialNumSteps: 15,
      lastUserInput: '<USER_REQUEST>/coord 把总控抢回来</USER_REQUEST>',
    },
    env,
  );
  const oldSlashMsg = oldSlashCoord?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(oldSlashMsg, /Project Coordinator Retired/);
  assert.doesNotMatch(oldSlashMsg, /Project Coordinator Standing Protocol/);
  assert.equal(loadRegistry().coordinators[keyA].conversationId, 'conv-hook-new');

  // 4. After /compact on retired coordinator (stepCount drops), retirement notice re-injects
  const oldAfterCompact = runHook(
    'PreInvocation',
    { conversationId: 'conv-hook-old', initialNumSteps: 3, lastUserInput: '<USER_REQUEST>压缩后提问</USER_REQUEST>' },
    env,
  );
  assert.match(
    oldAfterCompact?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
    /Project Coordinator Retired/,
  );

  // 5. New active coordinator receives v16 standing protocol + ONLY recent thr-051 (NOT stale thr-050!)
  const newTurn1 = runHook(
    'PreInvocation',
    { conversationId: 'conv-hook-new', initialNumSteps: 1, lastUserInput: '<USER_REQUEST>开始工作</USER_REQUEST>' },
    env,
  );
  assert.equal(newTurn1.injectSteps?.length, 2);
  assert.match(newTurn1.injectSteps[0].systemMessage.systemMessage, /Project Coordinator Standing Protocol/);
  const updateMsg = newTurn1.injectSteps[1].systemMessage.systemMessage;
  assert.match(updateMsg, /thr-051/);
  assert.doesNotMatch(updateMsg, /thr-050/);
  assert.equal(loadRegistry().coordinators[keyA].directiveVersion, 28);

  // 6. Rebinding again to conv-hook-third updates retirement notice for conv-hook-old
  await rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-hook-third' });
  const oldTurnAfterThird = runHook(
    'PreInvocation',
    { conversationId: 'conv-hook-old', initialNumSteps: 5, lastUserInput: '<USER_REQUEST>还在吗</USER_REQUEST>' },
    env,
  );
  assert.match(
    oldTurnAfterThird?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
    /conversation:\/\/conv-hook-third/,
  );
});

test('P1-2, P1-3 & retired write guards: promotes new + demotes old coordinator, validates target via LS before updating annotations, and rejects retired IDs on all write operations', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-rebind-validate-');
  const repoA = join(tempRoot, 'val-repo');
  mkdirSync(repoA, { recursive: true });
  const keyA = normalizeKey(repoA);

  const ls = await startMockLs(t, {
    strictConversations: true,
    conversations: [
      {
        id: 'conv-val-old',
        annotations: { title: '[Coordinator] ValRepo', pinned: true },
        metadata: { projectId: 'proj-val' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      {
        id: 'conv-val-new',
        annotations: { title: 'Fresh Session' },
        metadata: { projectId: 'proj-val' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      {
        id: 'conv-val-archived',
        annotations: { title: 'Archived Chat', archived: true },
        metadata: { projectId: 'proj-val' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      {
        id: 'conv-val-tagged-worker',
        annotations: { title: 'Worker Outside Registry', tags: ['project-thread'] },
        metadata: { projectId: 'proj-val' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      {
        id: 'conv-val-other-proj',
        annotations: { title: 'Other Project Chat' },
        metadata: { projectId: 'proj-other' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
    ],
  });

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-val-old',
    projectId: 'proj-val',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] ValRepo',
    groupId: 'proj-grp-val',
  };
  reg.threads['thr-070'] = {
    threadId: 'thr-070',
    conversationId: 'conv-val-w70',
    coordinatorId: 'conv-val-old',
    workspaceKey: keyA,
    title: 'Active worker 70',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(reg);

  const dec = addDecision({
    workspacePath: repoA,
    coordinatorId: 'conv-val-old',
    threadId: 'thr-070',
    title: '测试决策',
  });

  // 1. P1-3 target validation rejections — and ZERO UpdateConversation calls on failure!
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: '   ' }),
    /required/,
  );
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'bad id with spaces' }),
    /Invalid/,
  );
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-does-not-exist' }),
    /does not exist|not found/i,
  );
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-val-archived' }),
    /archived conversation/i,
  );
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-val-tagged-worker' }),
    /Worker Thread/i,
  );
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-val-other-proj' }),
    /different project/i,
  );
  assert.equal(
    ls.updatedConversations.length,
    0,
    'UpdateConversation must NEVER be called when validation fails',
  );

  // 2. Valid rebind promotes new Coordinator AND demotes old Coordinator
  const okRes = await rebindCoordinator({
    workspacePath: repoA,
    newCoordinatorId: 'conv-val-new',
  });
  assert.equal(okRes.ok, true);
  assert.equal(ls.updatedConversations.length, 2);

  const promoteCall = ls.updatedConversations.find((u) => u.conversationId === 'conv-val-new');
  const demoteCall = ls.updatedConversations.find((u) => u.conversationId === 'conv-val-old');
  assert.ok(promoteCall, 'must promote new Coordinator');
  assert.equal(promoteCall.annotations?.pinned, true);
  assert.match(promoteCall.annotations?.title || '', /^\[Coordinator\] /);
  assert.ok(promoteCall.annotations?.tags?.includes('project-coordinator'));

  assert.ok(demoteCall, 'must demote retired Coordinator');
  assert.equal(demoteCall.annotations?.pinned, false);
  assert.match(demoteCall.annotations?.title || '', /^\[Retired Coordinator\] /);
  assert.ok(demoteCall.annotations?.tags?.includes('project-coordinator-retired'));

  // 3. Retired Coordinator ID MUST be rejected on ALL write operations
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoA,
        coordinatorId: 'conv-val-old',
        title: 'Blocked dispatch',
        taskPrompt: 'Should fail',
        createWorktree: false,
      }),
    /has been retired/,
  );
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-070',
        message: 'Blocked message',
        coordinatorId: 'conv-val-old',
      }),
    /has been retired/,
  );
  await assert.rejects(
    () => archiveThread('thr-070', { removeWorktree: false, coordinatorId: 'conv-val-old' }),
    /has been retired/,
  );
  await assert.rejects(
    () => cleanupThreadWorktree('thr-070', { coordinatorId: 'conv-val-old' }),
    /has been retired/,
  );
  await assert.rejects(
    () =>
      updateProjectMemory({
        workspacePath: repoA,
        coordinatorId: 'conv-val-old',
        content: 'Blocked write',
        mode: 'append',
      }),
    /has been retired/,
  );
  assert.throws(
    () =>
      addDecision({
        workspacePath: repoA,
        coordinatorId: 'conv-val-old',
        title: 'Blocked decision',
      }),
    /has been retired/,
  );
  assert.throws(
    () => resolveDecision(dec.id, { coordinatorId: 'conv-val-old' }),
    /has been retired/,
  );
  assert.throws(
    () => dismissDecision(dec.id, { coordinatorId: 'conv-val-old' }),
    /has been retired/,
  );

  // Read-only memory access remains allowed
  const readMem = await updateProjectMemory({
    workspacePath: repoA,
    coordinatorId: 'conv-val-old',
    mode: 'read',
  });
  assert.equal(typeof readMem.content, 'string');
});

test('getEffectiveSettings, resolveDefaultDispatchModel (including retired-only lookup without scope args), and listCoordinatorCandidates reflect newly rebound coordinator immediately', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-rebind-inherit-');
  const genMeta = new Map();
  const conversations = [
    {
      id: 'conv-inh-old',
      annotations: { title: '[Coordinator] InheritRepo' },
      metadata: { projectId: 'proj-inh' },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-28T01:00:00Z' },
    },
    {
      id: 'conv-inh-new',
      annotations: { title: 'Fresh Planning Chat' },
      metadata: { projectId: 'proj-inh' },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-28T02:00:00Z' },
    },
    {
      id: 'conv-inh-worker',
      annotations: { title: '[thr-060] Worker', tags: ['project-thread'] },
      metadata: { projectId: 'proj-inh' },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-28T02:05:00Z' },
    },
  ];
  await startMockLs(t, { generatorMetadataByCascade: genMeta, conversations });

  const repoA = join(tempRoot, 'inherit-rebind-repo');
  mkdirSync(repoA, { recursive: true });
  const keyA = normalizeKey(repoA);

  genMeta.set('conv-inh-old', [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M528',
        responseModel: 'gemini-4-hydrogen-xhigh',
        modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
      },
    },
  ]);

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-inh-old',
    projectId: 'proj-inh',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] InheritRepo',
  };
  reg.threads['thr-060'] = {
    threadId: 'thr-060',
    conversationId: 'conv-inh-worker',
    coordinatorId: 'conv-inh-old',
    workspaceKey: keyA,
    title: 'Active worker',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(reg);
  saveSettings({ defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit' } });

  const candRes = await listCoordinatorCandidates({
    workspacePath: repoA,
    coordinatorId: 'conv-inh-old',
    conversationId: 'conv-inh-new',
  });
  assert.equal(candRes.ok, true);
  assert.equal(candRes.activeThreadCount, 1);
  assert.equal(candRes.candidates.length, 1);
  assert.equal(candRes.candidates[0].id, 'conv-inh-new');
  assert.equal(candRes.candidates[0].isCurrentHost, true);

  const beforeEff = await getEffectiveSettings({ workspacePath: repoA });
  assert.equal(beforeEff.coordinatorId, 'conv-inh-old');
  assert.equal(beforeEff.coordinatorModelDisplayName, 'Gemini 4 Hydrogen (XHigh)');

  // Rebind to Turn-0 conv-inh-new
  await rebindCoordinator({ workspacePath: repoA, newCoordinatorId: 'conv-inh-new' });

  // Passing ONLY the retired coordinatorId (no workspacePath / projectId!) still resolves to conv-inh-new
  const retiredOnlyEff = await getEffectiveSettings({ coordinatorId: 'conv-inh-old' });
  assert.equal(retiredOnlyEff.coordinatorId, 'conv-inh-new');
  assert.equal(retiredOnlyEff.coordinatorModel, '');
  assert.equal(retiredOnlyEff.coordinatorModelDisplayName, '');
  assert.equal(await resolveDefaultDispatchModel({ workspacePath: repoA, createWorktree: true }), 'pro');

  genMeta.set('conv-inh-new', [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M534',
        responseModel: 'gemini-4-neon-low',
        modelDisplayName: 'Gemini 4 Neon (Low)',
      },
    },
  ]);
  const turn1Eff = await getEffectiveSettings({ workspacePath: repoA });
  assert.equal(turn1Eff.coordinatorId, 'conv-inh-new');
  assert.equal(turn1Eff.coordinatorModel, 'gemini-4-neon-low');
  assert.equal(turn1Eff.coordinatorModelDisplayName, 'Gemini 4 Neon (Low)');
  assert.equal(
    await resolveDefaultDispatchModel({ workspacePath: repoA, createWorktree: false }),
    'gemini-4-neon-low',
  );
});

test('Sidecar API, UI rebind modal, 3-locale I18N, P1-4 coordinator button visibility & message source guard, zero middle dots, zero native dialogs, and LF endings', () => {
  const mainMjs = readFileSync(new URL('../sidecars/threads/main.mjs', import.meta.url), 'utf8');
  const indexHtml = readFileSync(new URL('../sidecars/threads/index.html', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const themeCss = readFileSync(new URL('../sidecars/threads/theme.css', import.meta.url), 'utf8');
  const hookMjs = readFileSync(new URL('../scripts/hook-handler.mjs', import.meta.url), 'utf8');

  // 1. Backend routes, API revision/capabilities, & hook-handler lock discipline
  assert.match(mainMjs, /registerDualApi\(['"]\/api\/rebind_coordinator['"]/);
  assert.match(mainMjs, /app\.api\(['"]\/api\/create_and_rebind_coordinator['"]\s*,\s*handleCreateAndRebindCoordinator\s*,\s*['"]POST['"]\)/);
  assert.match(mainMjs, /registerDualApi\(['"]\/api\/coordinator_candidates['"]/);
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*49\s*;/);
  assert.match(mainMjs, /['"]rebind_coordinator['"]/);
  assert.match(mainMjs, /['"]create_and_rebind_coordinator['"]/);
  assert.match(mainMjs, /['"]coordinator_candidates['"]/);
  assert.match(mainMjs, /['"]review_model['"]/);
  assert.match(mainMjs, /['"]decision_custom_reply['"]/);
  assert.match(mainMjs, /['"]topic_memory['"]/);
  assert.match(mainMjs, /['"]watchdog_patrol['"]/);
  assert.match(mainMjs, /['"]unified_local_thread_id['"]/);
  assert.match(mainMjs, /handleRebindCoordinator[\s\S]*?serverInfo:\s*buildServerInfo\(\)/);
  assert.match(mainMjs, /handleCreateAndRebindCoordinator[\s\S]*?serverInfo:\s*buildServerInfo\(\)/);
  assert.match(mainMjs, /handleCoordinatorCandidates[\s\S]*?serverInfo:\s*buildServerInfo\(\)/);
  assert.equal(/execFileSync/.test(mainMjs), false, 'sidecars/threads/main.mjs must never use execFileSync');
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*49\s*;/);
  assert.match(appJs, /function\s+supportsCreateAndRebindCoordinator\s*\(/);
  assert.match(appJs, /fetchJsonWithTimeout\(\s*`\/api\/coordinator_candidates\?\$\{qs\}`/);
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/rebind_coordinator['"][\s\S]*?timeoutMs:\s*0[\s\S]*?allowGetFallback:\s*false[\s\S]*?expectServerInfo:\s*true/,
  );
  assert.match(appJs, /!res\?\.ok\s*\|\|\s*res\.action\s*!==\s*['"]rebind_coordinator['"]/);
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/create_and_rebind_coordinator['"][\s\S]*?timeoutMs:\s*0[\s\S]*?allowGetFallback:\s*false[\s\S]*?expectServerInfo:\s*true/,
  );
  assert.match(appJs, /res\.action\s*!==\s*['"]create_and_rebind_coordinator['"]/);
  assert.match(hookMjs, /const\s+DIRECTIVE_VERSION\s*=\s*28\s*;/);
  assert.doesNotMatch(hookMjs, /\bsaveRegistry\b/, 'hook-handler must use mutateRegistry exclusively');

  // 2. HTML structure & message event source validation
  assert.match(indexHtml, /id="btn-rebind-coord"/);
  assert.match(indexHtml, /id="pt-modal-rebind-box"/);
  assert.match(indexHtml, /id="pt-rebind-create-box"/);
  assert.match(indexHtml, /id="btn-pt-modal-rebind-create"/);
  assert.match(indexHtml, /id="pt-rebind-empty-candidates"/);
  assert.match(indexHtml, /id="pt-modal-rebind-input"/);
  assert.match(indexHtml, /id="pt-modal-rebind-select"/);
  assert.match(appJs, /e\.source\s*!==\s*window\.parent\s*&&\s*e\.source\s*!==\s*window/);

  // 3. App wiring: /api/rebind_coordinator, /api/create_and_rebind_coordinator, settings cache clear, zero native confirm/alert/prompt
  assert.match(appJs, /\/api\/rebind_coordinator/);
  assert.match(appJs, /\/api\/create_and_rebind_coordinator/);
  assert.match(appJs, /loadedSettingsData\s*=\s*null/);
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  // 4. CSS rules
  assert.match(themeCss, /\.coord-switch-btn\s*\{/);
  assert.match(themeCss, /\.pt-modal-rebind-box\s*\{/);
  assert.match(themeCss, /\.pt-rebind-create-box\s*\{/);
  assert.match(themeCss, /\.pt-rebind-empty\s*\{/);
  assert.match(themeCss, /\.pt-rebind-hint\.is-guide\s*\{/);
  assert.match(themeCss, /\.pt-rebind-route\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.pt-rebind-route\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.pt-rebind-create-box\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.pt-rebind-empty\s*\{/);

  // 5. 3-locale I18N completeness and zero middle dot in all new rebind strings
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
  const computeUiStateFn = extractFunctionSource(appJs, 'computeCoordinatorUiState');
  const ctx = {};
  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)};
    ${computeUiStateFn}
    this.I18N = I18N;
    this.computeCoordinatorUiState = computeCoordinatorUiState;
    `,
    ctx,
  );

  const rebindI18nKeys = [
    'coordSwitchBtn',
    'coordSwitchThisBtn',
    'coordSwitchTip',
    'coordSwitchThisTip',
    'rebindModalTitle',
    'rebindModalOldLabel',
    'rebindModalNewLabel',
    'rebindModalUnselected',
    'rebindModalSelectLabel',
    'rebindModalSelectPlaceholder',
    'rebindModalSelectManual',
    'rebindModalInputLabel',
    'rebindModalInputPh',
    'rebindModalCurrentTag',
    'rebindModalRetiredTag',
    'rebindModalHostHint',
    'rebindModalOnOldCoordHint',
    'rebindModalOnWorkerHint',
    'rebindModalNoHostHint',
    'rebindCreateBoxTitle',
    'rebindCreateBoxDesc',
    'rebindCreateBtn',
    'rebindCreateWorking',
    'rebindCreateSuccessToast',
    'rebindCreateErrToast',
    'rebindCreateUnsupportedErr',
    'rebindCandidatesLoading',
    'rebindCandidatesEmptyWithCreate',
    'rebindCandidatesEmptyLegacy',
    'rebindModalMigratePill',
    'rebindModalNotice',
    'rebindModalConfirm',
    'rebindModalSwitching',
    'rebindErrEmpty',
    'rebindErrInvalidFormat',
    'rebindErrSame',
    'rebindErrWorker',
    'rebindErrToast',
    'rebindSuccessToast',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of rebindI18nKeys) {
      const val = ctx.I18N[loc][k];
      assert.ok(val !== undefined, `Missing ${loc}.${k}`);
      const rendered = typeof val === 'function' ? val(2) : val;
      assert.equal(String(rendered).includes('\u00b7'), false, `${loc}.${k} must not use middle dot`);
    }
  }

  // 6. Verify coordinator button visibility, deduplication, and P1-4 fallback edge cases
  const sampleThreads = [
    { threadId: 'thr-001', conversationId: 'conv-worker-1', archived: false },
  ];

  // (a) Unbound project: all coordinator controls hidden
  const sUnbound = ctx.computeCoordinatorUiState({
    coordConvId: '',
    hostConvId: 'conv-any',
    hasLiveHostConvId: true,
    manualPopoutConvId: '',
    threads: sampleThreads,
  });
  assert.equal(sUnbound.hasCoord, false);
  assert.equal(sUnbound.showHeaderCoordBtn, false);
  assert.equal(sUnbound.showCardCoordBtn, false);
  assert.equal(sUnbound.showChatCoordBtn, false);
  assert.equal(sUnbound.showRebindBtn, false);

  // (b) Live host IS ON Coordinator: ALL "Back to Coordinator" buttons hidden, switch button calm
  const sOnCoord = ctx.computeCoordinatorUiState({
    coordConvId: 'conv-coord-1',
    hostConvId: 'conv-coord-1',
    hasLiveHostConvId: true,
    manualPopoutConvId: '',
    threads: sampleThreads,
  });
  assert.equal(sOnCoord.isOnCoordinator, true);
  assert.equal(sOnCoord.away, false);
  assert.equal(sOnCoord.showHeaderCoordBtn, false);
  assert.equal(sOnCoord.showCardCoordBtn, false);
  assert.equal(sOnCoord.showChatCoordBtn, false);
  assert.equal(sOnCoord.goalCardClickable, false);
  assert.equal(sOnCoord.showRebindBtn, true);
  assert.equal(sOnCoord.highlightRebindBtn, false);

  // (c) Live host IS ON Coordinator even if stale manualPopoutConvId remained: live host wins!
  const sOnCoordStalePopout = ctx.computeCoordinatorUiState({
    coordConvId: 'conv-coord-1',
    hostConvId: 'conv-coord-1',
    hasLiveHostConvId: true,
    manualPopoutConvId: 'conv-worker-1',
    threads: sampleThreads,
  });
  assert.equal(sOnCoordStalePopout.isOnCoordinator, true);
  assert.equal(sOnCoordStalePopout.showHeaderCoordBtn, false);
  assert.equal(sOnCoordStalePopout.showCardCoordBtn, false);
  assert.equal(sOnCoordStalePopout.showChatCoordBtn, false);
  assert.equal(sOnCoordStalePopout.activeMainWorkerConvId, '');

  // (d) P1-4: Static URL fallback (hasLiveHostConvId: false) with active manualPopoutConvId -> popout wins!
  const sStaticFallbackPopout = ctx.computeCoordinatorUiState({
    coordConvId: 'conv-coord-1',
    hostConvId: 'conv-coord-1',
    hasLiveHostConvId: false,
    manualPopoutConvId: 'conv-worker-1',
    threads: sampleThreads,
  });
  assert.equal(sStaticFallbackPopout.isOnCoordinator, false);
  assert.equal(sStaticFallbackPopout.away, true);
  assert.equal(sStaticFallbackPopout.showHeaderCoordBtn, false);
  assert.equal(sStaticFallbackPopout.showCardCoordBtn, true);
  assert.equal(sStaticFallbackPopout.showChatCoordBtn, true);
  assert.equal(sStaticFallbackPopout.activeMainWorkerConvId, 'conv-worker-1');

  // (e) P1-4: Unknown host (hostConvId empty, no popout) -> NOT falsely on Coordinator; shows single calm card entry only
  const sUnknownHost = ctx.computeCoordinatorUiState({
    coordConvId: 'conv-coord-1',
    hostConvId: '',
    hasLiveHostConvId: false,
    manualPopoutConvId: '',
    threads: sampleThreads,
  });
  assert.equal(sUnknownHost.isOnCoordinator, false);
  assert.equal(sUnknownHost.away, false);
  assert.equal(sUnknownHost.cardCoordCalm, true);
  assert.equal(sUnknownHost.showHeaderCoordBtn, false);
  assert.equal(sUnknownHost.showCardCoordBtn, true);
  assert.equal(sUnknownHost.showChatCoordBtn, false);
  assert.equal(sUnknownHost.goalCardClickable, true);

  // (f) Main window is on a Worker Thread (confirmed away): single back button on board + chat header
  const sOnWorker = ctx.computeCoordinatorUiState({
    coordConvId: 'conv-coord-1',
    hostConvId: 'conv-worker-1',
    hasLiveHostConvId: true,
    manualPopoutConvId: '',
    threads: sampleThreads,
  });
  assert.equal(sOnWorker.isOnCoordinator, false);
  assert.equal(sOnWorker.away, true);
  assert.equal(sOnWorker.showHeaderCoordBtn, false);
  assert.equal(sOnWorker.showCardCoordBtn, true);
  assert.equal(sOnWorker.showChatCoordBtn, true);
  assert.equal(sOnWorker.goalCardClickable, true);
  assert.equal(sOnWorker.activeMainWorkerConvId, 'conv-worker-1');
  assert.equal(sOnWorker.highlightRebindBtn, false);

  // (g) Main window is on a different non-worker conversation: single back button + gentle Switch-to-This highlight
  const sOnOther = ctx.computeCoordinatorUiState({
    coordConvId: 'conv-coord-1',
    hostConvId: 'conv-fresh-session',
    hasLiveHostConvId: true,
    manualPopoutConvId: '',
    threads: sampleThreads,
  });
  assert.equal(sOnOther.isOnCoordinator, false);
  assert.equal(sOnOther.showHeaderCoordBtn, false);
  assert.equal(sOnOther.showCardCoordBtn, true);
  assert.equal(sOnOther.showChatCoordBtn, true);
  assert.equal(sOnOther.switchableHostConvId, 'conv-fresh-session');
  assert.equal(sOnOther.highlightRebindBtn, true);

  // 7. LF line endings check on all modified/added .mjs files
  for (const rel of [
    '../lib/ls-client.mjs',
    '../lib/store.mjs',
    '../scripts/hook-handler.mjs',
    '../sidecars/threads/main.mjs',
    '../tests/coordinator-rebind.test.mjs',
  ]) {
    const raw = readFileSync(new URL(rel, import.meta.url));
    assert.ok(!raw.includes(Buffer.from('\r')), `${rel} must use LF line endings`);
  }
});

test('Issue #35: POST /api/create_and_rebind_coordinator full lifecycle, migration notice auto-clear, v19 injection, concurrency lock, LS failure fail-closed, orphan cleanup, and POST /api/rebind_coordinator hardening', async (t) => {
  const env = createTempEnv(t, 'pt-issue35-create-');
  const repoA = join(env.tempRoot, 'apt-alpha');
  const repoB = join(env.tempRoot, 'apt-beta');
  const repoUnbound = join(env.tempRoot, 'apt-unbound');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  mkdirSync(repoUnbound, { recursive: true });
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const createCalls = [];
  const updateCalls = [];
  const deleteCalls = [];
  const conversations = [
    {
      id: 'conv-legacy-coord-a',
      annotations: { title: '[Coordinator] Alpha', pinned: true },
      metadata: { projectId: 'proj-alpha', environmentId: 'env-alpha' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    {
      id: 'conv-coord-b',
      annotations: { title: '[Coordinator] Beta', pinned: true },
      metadata: { projectId: 'proj-beta', environmentId: 'env-beta' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    {
      id: 'conv-valid-manual-a',
      annotations: { title: 'Existing Alpha Session' },
      metadata: { projectId: 'proj-alpha', environmentId: 'env-alpha' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
  ];

  let createMode = 'ok_slow'; // 'ok_slow' | 'fail_500' | 'empty_id' | 'orphan_wrong_project'
  let createSeq = 0;

  const lsServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/exa.language_server_pb.LanguageServerService/ReadProject') {
        if (payload.id === 'proj-alpha') {
          res.end(
            JSON.stringify({
              project: {
                id: 'proj-alpha',
                name: 'Alpha Studio',
                projectResources: {
                  resources: [{ gitFolder: { folderUri: pathToFileURL(repoA).href } }],
                },
              },
            }),
          );
          return;
        }
        if (payload.id === 'proj-beta') {
          res.end(JSON.stringify({ project: { id: 'proj-beta', name: 'Beta Studio' } }));
          return;
        }
        res.end(JSON.stringify({ notFoundOnDisk: true }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createCalls.push(payload);
        const respond = () => {
          if (createMode === 'fail_500') {
            res.statusCode = 500;
            res.end(JSON.stringify({ message: 'LS CreateConversation unavailable' }));
            return;
          }
          if (createMode === 'empty_id') {
            res.end(JSON.stringify({ conversation: {} }));
            return;
          }
          createSeq += 1;
          const newId =
            createMode === 'orphan_wrong_project'
              ? `conv-orphan-${createSeq}`
              : `conv-created-coord-${createSeq}`;
          conversations.push({
            id: newId,
            annotations: { title: payload.title || '[Coordinator] Alpha Studio' },
            metadata: {
              projectId:
                createMode === 'orphan_wrong_project' ? 'proj-other-hijack' : payload.projectId || '',
              environmentId: payload.environmentId || '',
              workspaceUris: payload.workspaceUris || [],
            },
            state: { runState: 'RUN_STATE_IDLE' },
          });
          res.end(JSON.stringify({ conversation: { id: newId, state: { runState: 'RUN_STATE_IDLE' } } }));
        };
        if (createMode === 'ok_slow') {
          setTimeout(respond, 140);
        } else {
          respond();
        }
        return;
      }

      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const hit = conversations.find((c) => c.id === payload.conversationId);
        if (!hit) {
          res.statusCode = 404;
          res.end(JSON.stringify({ code: 'not_found', message: 'conversation not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: hit }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        updateCalls.push(payload);
        res.end(JSON.stringify({}));
        return;
      }

      if (req.url === '/product.v1.ConversationService/DeleteConversation') {
        deleteCalls.push(payload);
        res.end(JSON.stringify({}));
        return;
      }

      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.end(JSON.stringify({ conversations }));
        return;
      }

      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-issue35-test';
  t.after(() => new Promise((r) => lsServer.close(r)));

  // Seed migrated legacy marker + Repo A (with legacy coordinator + active/archived threads + decision) + Repo B
  writeFileSync(
    join(env.stateDir, '.migrated-from-project-threads.json'),
    JSON.stringify({
      version: 1,
      migratedAt: '2026-11-29T01:00:00Z',
      legacyCoordinatorIds: ['conv-legacy-coord-a'],
      dismissedScopes: {},
    }),
    'utf8',
  );

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-legacy-coord-a',
    retiredCoordinatorIds: ['conv-retired-a'],
    projectId: 'proj-alpha',
    environmentId: 'env-alpha',
    workspacePath: repoA,
    repoRoot: repoA,
    groupId: 'proj-grp-alpha',
    title: '[Coordinator] Alpha Studio',
    directiveVersion: 18,
    createdAt: '2026-11-29T01:00:00Z',
    updatedAt: '2026-11-29T01:00:00Z',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'conv-coord-b',
    projectId: 'proj-beta',
    environmentId: 'env-beta',
    workspacePath: repoB,
    repoRoot: repoB,
    groupId: 'proj-grp-beta',
    title: '[Coordinator] Beta Studio',
    directiveVersion: 19,
  };
  reg.threads['thr-a-1'] = {
    threadId: 'thr-a-1',
    conversationId: 'conv-wa-1',
    coordinatorId: 'conv-legacy-coord-a',
    workspaceKey: keyA,
    title: 'Active thread 1',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  reg.threads['thr-a-2'] = {
    threadId: 'thr-a-2',
    conversationId: 'conv-wa-2',
    coordinatorId: 'conv-legacy-coord-a',
    workspaceKey: keyA,
    title: 'Active thread 2',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  reg.threads['thr-a-arch'] = {
    threadId: 'thr-a-arch',
    conversationId: 'conv-wa-arch',
    coordinatorId: 'conv-legacy-coord-a',
    workspaceKey: keyA,
    title: 'Archived thread',
    runState: 'RUN_STATE_IDLE',
    archived: true,
  };
  saveRegistry(reg);

  const decA = addDecision({
    workspacePath: repoA,
    coordinatorId: 'conv-legacy-coord-a',
    threadId: 'thr-a-1',
    title: '待切走决策',
  });

  // Setup Sidecar main.mjs shim + probe server
  const sdkShimPath = join(env.tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, opts = {}) { this.body = body; this.opts = opts; } }
export class SidecarApp {
  constructor() { this.routes = []; globalThis.__LAST_SIDECAR_APP = this; }
  page(path, handler) { this.routes.push({ method: 'PAGE', path, handler }); }
  api(path, handler, method = 'GET') { this.routes.push({ method, path, handler }); }
  run() {}
  listen() {}
  start() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(env.tempRoot, 'sdk-loader.mjs');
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

  const mainUrl = pathToFileURL(join(REPO_ROOT, 'sidecars/threads/main.mjs')).href;
  const driverPath = join(env.tempRoot, 'probe-issue35-routes.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(${JSON.stringify(mainUrl)});
const app = globalThis.__LAST_SIDECAR_APP;
const findRoute = (method, path) => app.routes.find((r) => r.method === method && r.path === path)?.handler;
const createRoutes = app.routes.filter((r) => r.path === '/api/create_and_rebind_coordinator').map((r) => r.method);
const stateH = findRoute('GET', '/api/state');
const createPost = findRoute('POST', '/api/create_and_rebind_coordinator');
const rebindPost = findRoute('POST', '/api/rebind_coordinator');

const repoA = ${JSON.stringify(repoA)};
const repoB = ${JSON.stringify(repoB)};
const repoUnbound = ${JSON.stringify(repoUnbound)};
const keyB = ${JSON.stringify(keyB)};

const stateBefore = await stateH({ workspace: repoA });

// 1. Fail-closed rejections (empty scope, wildcard, proto, cross-project, retired, unbound)
const rEmpty = await createPost({});
const rWild = await createPost({ workspaceKey: '*' });
const rProto = await createPost({ workspaceKey: '__proto__' });
const rCrossKey = await createPost({ workspace: repoA, workspaceKey: keyB });
const rCrossCoord = await createPost({ workspace: repoA, coordinatorId: 'conv-coord-b' });
const rCrossProj = await createPost({ workspace: repoA, projectId: 'proj-beta' });
const rRetired = await createPost({ workspace: repoA, coordinatorId: 'conv-retired-a' });
const rUnbound = await createPost({ workspace: repoUnbound });

// 2. Missing newCoordinatorId on /api/rebind_coordinator MUST NOT silently treat conversationId as newCoordinatorId
const rRebindNoNewId = await rebindPost({
  workspace: repoA,
  coordinatorId: 'conv-legacy-coord-a',
  conversationId: 'conv-valid-manual-a',
});

// 3. Concurrent calls to POST /api/create_and_rebind_coordinator on same scope -> 1 succeeds, 1 deduplicated
const [c1, c2] = await Promise.all([
  createPost({ workspace: repoA, coordinatorId: 'conv-legacy-coord-a' }),
  createPost({ workspace: repoA, coordinatorId: 'conv-legacy-coord-a' }),
]);
const stateAfter = await stateH({ workspace: repoA });

// 4. Valid explicit /api/rebind_coordinator returns action: 'rebind_coordinator'
const rRebindOk = await rebindPost({
  workspace: repoA,
  coordinatorId: c1.ok ? c1.coordinatorId : c2.coordinatorId,
  newCoordinatorId: 'conv-valid-manual-a',
});

process.stdout.write(JSON.stringify({
  createRoutes,
  stateBefore,
  rEmpty,
  rWild,
  rProto,
  rCrossKey,
  rCrossCoord,
  rCrossProj,
  rRetired,
  rUnbound,
  rRebindNoNewId,
  c1,
  c2,
  stateAfter,
  rRebindOk,
}));
process.exit(0);
`,
    'utf8',
  );

  const { stdout } = await execFileAsync(process.execPath, [driverPath], {
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      APT_PLUGIN_ROOT: REPO_ROOT,
    }),
    encoding: 'utf8',
  });
  const probe = JSON.parse(stdout);

  // Route is strictly POST-only
  assert.deepEqual(probe.createRoutes, ['POST']);
  assert.equal(probe.stateBefore.serverInfo.apiRevision, 49);
  assert.equal(probe.stateBefore.serverInfo.capabilities.includes('create_and_rebind_coordinator'), true);
  assert.equal(probe.stateBefore.serverInfo.capabilities.length, 60);
  assert.equal(probe.stateBefore.migrationNotice.visible, true);

  // Rejections fail closed before hitting CreateConversation
  for (const rej of [
    probe.rEmpty,
    probe.rWild,
    probe.rProto,
    probe.rCrossKey,
    probe.rCrossCoord,
    probe.rCrossProj,
    probe.rRetired,
    probe.rUnbound,
  ]) {
    assert.equal(rej.ok, false);
    assert.equal(rej.action, 'create_and_rebind_coordinator');
    assert.ok(rej.error);
  }
  assert.match(probe.rCrossKey.error, /Cross-project/i);
  assert.match(probe.rCrossCoord.error, /Cross-project|does not match/i);
  assert.match(probe.rCrossProj.error, /Cross-project/i);
  assert.match(probe.rRetired.error, /retired/i);
  assert.match(probe.rUnbound.error, /No active Coordinator/i);

  // /api/rebind_coordinator rejects missing newCoordinatorId (does NOT hijack via conversationId)
  assert.equal(probe.rRebindNoNewId.ok, false);
  assert.equal(probe.rRebindNoNewId.action, 'rebind_coordinator');
  assert.match(probe.rRebindNoNewId.error, /required/i);

  // Concurrency guard: exactly 1 succeeded, 1 deduplicated; CreateConversation called ONLY ONCE across all calls above!
  const pair = [probe.c1, probe.c2];
  const winner = pair.find((x) => x.ok === true);
  const dup = pair.find((x) => x.ok === false);
  assert.ok(winner, 'One concurrent request must succeed');
  assert.ok(dup, 'Second concurrent request must be deduplicated');
  assert.equal(dup.action, 'create_and_rebind_coordinator');
  assert.equal(dup.inProgress, true);
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.errorCode, 'in_progress');
  assert.equal(createCalls.length, 1, 'CreateConversation must be invoked exactly once');

  // Verify CreateConversation payload (projectId, environmentId, workspaceUris, groupId, title, tags, zero LLM prompt)
  const cc = createCalls[0];
  assert.equal(cc.projectId, 'proj-alpha');
  assert.equal(cc.environmentId, 'env-alpha');
  assert.deepEqual(cc.workspaceUris, [pathToFileURL(repoA).href]);
  assert.equal(cc.conversationGroupId, 'proj-grp-alpha');
  assert.equal(cc.title, '[Coordinator] Alpha Studio');
  assert.ok(Array.isArray(cc.tags) && cc.tags.includes('project-coordinator'));
  assert.ok(cc.tags.includes('group:proj-grp-alpha'));
  assert.equal(cc.prompt, undefined, 'Must NOT send an initial LLM prompt turn');

  assert.equal(winner.action, 'create_and_rebind_coordinator');
  assert.equal(winner.coordinatorId, 'conv-created-coord-1');
  assert.equal(winner.title, '[Coordinator] Alpha Studio');
  assert.equal(winner.migratedCount, 2);

  // Migration banner naturally clears because new UUID is not in legacyCoordinatorIds
  assert.equal(probe.stateAfter.migrationNotice.visible, false);
  assert.equal(probe.stateAfter.migrationNotice.activeCoordinatorIsLegacy, false);

  // Explicit rebind_coordinator returns action: 'rebind_coordinator'
  assert.equal(probe.rRebindOk.ok, true);
  assert.equal(probe.rRebindOk.action, 'rebind_coordinator');
  assert.equal(probe.rRebindOk.coordinatorId, 'conv-valid-manual-a');

  // Direct store test: verify directiveVersion: 0 after createAndRebindCoordinator & PreInvocation injects v19
  createMode = 'ok_fast';
  const resDirect = await createAndRebindCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-valid-manual-a',
  });
  assert.equal(resDirect.ok, true);
  assert.equal(resDirect.action, 'create_and_rebind_coordinator');
  const createdId = resDirect.coordinatorId;
  const regAfterCreate = loadRegistry({ bypassCache: true });
  assert.equal(regAfterCreate.coordinators[keyA].conversationId, createdId);
  assert.equal(regAfterCreate.coordinators[keyA].directiveVersion, 0);
  assert.equal(regAfterCreate.threads['thr-a-1'].coordinatorId, createdId);
  assert.equal(regAfterCreate.threads['thr-a-2'].coordinatorId, createdId);
  assert.equal(regAfterCreate.threads['thr-a-arch'].coordinatorId, 'conv-legacy-coord-a');
  assert.equal(regAfterCreate.decisions[decA.id].coordinatorId, createdId);
  assert.equal(regAfterCreate.coordinators[keyB].conversationId, 'conv-coord-b');

  // New Coordinator first turn auto-injects v19 apt_coordinator protocol
  const hookOut = runHook(
    'PreInvocation',
    { conversationId: createdId, initialNumSteps: 1, lastUserInput: '<USER_REQUEST>开始协调</USER_REQUEST>' },
    env,
  );
  const sysMsg = hookOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(sysMsg, /Project Coordinator Standing Protocol/);
  assert.match(sysMsg, /apt_coordinator/);
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[keyA].directiveVersion, 28);

  // LS CreateConversation failure (500 and empty id) -> fail-closed, existing Coordinator untouched!
  const beforeFailUpdates = updateCalls.length;
  createMode = 'fail_500';
  await assert.rejects(
    () => createAndRebindCoordinator({ workspacePath: repoA, coordinatorId: createdId }),
    /HTTP 500|unavailable/,
  );
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[keyA].conversationId, createdId);
  assert.equal(updateCalls.length, beforeFailUpdates);

  createMode = 'empty_id';
  await assert.rejects(
    () => createAndRebindCoordinator({ workspacePath: repoA, coordinatorId: createdId }),
    /required/,
  );
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[keyA].conversationId, createdId);

  // Create succeeds, but rebindCoordinator fails (e.g. created conv belongs to wrong project) ->
  // existing Coordinator untouched AND orphan conversation is deleted!
  deleteCalls.length = 0;
  createMode = 'orphan_wrong_project';
  await assert.rejects(
    () => createAndRebindCoordinator({ workspacePath: repoA, coordinatorId: createdId }),
    /failed to switch Coordinator.*different project/i,
  );
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[keyA].conversationId, createdId);
  assert.equal(deleteCalls.length, 1);
  assert.match(deleteCalls[0].conversationId, /^conv-orphan-/);

  // Direct rebindCoordinator also refuses silent fallback from conversationId
  await assert.rejects(
    () => rebindCoordinator({ workspacePath: repoA, conversationId: 'conv-valid-manual-a' }),
    /required/,
  );
});

test('Issue #35: listCoordinatorCandidates validates hostConvId format, falls back on ListConversations({ projectId }) error/empty, and strictly filters cross-project sessions', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-issue35-cands-');
  const repoA = join(tempRoot, 'cand-repo-a');
  const repoB = join(tempRoot, 'cand-repo-b');
  const repoLocal = join(tempRoot, 'cand-repo-local');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  mkdirSync(repoLocal, { recursive: true });
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const keyLocal = normalizeKey(repoLocal);

  let listMode = 'throw_on_proj'; // 'throw_on_proj' | 'empty_on_proj'
  const getCalls = [];
  const allConversations = [
    {
      id: 'conv-a-coord',
      annotations: { title: '[Coordinator] Repo A' },
      metadata: { projectId: 'proj-a' },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T01:00:00Z' },
    },
    {
      id: 'conv-a-cand-by-proj',
      annotations: { title: 'Alpha Planning' },
      metadata: { projectId: 'proj-a' },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T02:00:00Z' },
    },
    {
      id: 'conv-a-cand-by-ws',
      annotations: { title: 'Alpha Local Workspace Chat' },
      metadata: {
        workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(repoA).href }],
      },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T02:10:00Z' },
    },
    {
      id: 'conv-b-foreign-proj',
      annotations: { title: 'Beta Secret Chat' },
      metadata: { projectId: 'proj-b' },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T03:00:00Z' },
    },
    {
      id: 'conv-b-foreign-ws',
      annotations: { title: 'Beta Workspace Chat' },
      metadata: {
        workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(repoB).href }],
      },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T03:10:00Z' },
    },
    {
      id: 'conv-unscoped-mystery',
      annotations: { title: 'Unattributed Chat' },
      metadata: {},
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T04:00:00Z' },
    },
    {
      id: 'conv-local-match',
      annotations: { title: 'Local Repo Chat' },
      metadata: { workspaceUris: [pathToFileURL(repoLocal).href] },
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T02:30:00Z' },
    },
  ];

  const lsServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        getCalls.push(payload.conversationId);
        const hit = allConversations.find((c) => c.id === payload.conversationId);
        if (!hit) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: hit }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        if (payload.projectId) {
          if (listMode === 'throw_on_proj') {
            res.statusCode = 500;
            res.end(JSON.stringify({ message: 'projectId filter unsupported' }));
            return;
          }
          if (listMode === 'empty_on_proj') {
            res.end(JSON.stringify({ conversations: [] }));
            return;
          }
        }
        res.end(JSON.stringify({ conversations: allConversations }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-cands-test';
  t.after(() => new Promise((r) => lsServer.close(r)));

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-a-coord',
    retiredCoordinatorIds: ['conv-a-retired'],
    projectId: 'proj-a',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] Repo A',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'conv-b-coord',
    projectId: 'proj-b',
    workspacePath: repoB,
    repoRoot: repoB,
    title: '[Coordinator] Repo B',
  };
  reg.coordinators[keyLocal] = {
    key: keyLocal,
    conversationId: 'conv-local-coord',
    workspacePath: repoLocal,
    repoRoot: repoLocal,
    title: '[Coordinator] Local Repo',
  };
  saveRegistry(reg);

  // 1. Invalid hostConvId like "[Coordinator] APT" is NOT passed to GetConversation and NOT pushed into candidates
  assert.equal(isValidConversationIdFormat('[Coordinator] APT'), false);
  assert.equal(isValidConversationIdFormat('conv-valid-123'), true);

  // Fallback when ListConversations({ projectId }) throws
  listMode = 'throw_on_proj';
  const resThrow = await listCoordinatorCandidates({
    workspacePath: repoA,
    coordinatorId: 'conv-a-coord',
    conversationId: '[Coordinator] APT',
  });
  assert.equal(getCalls.includes('[Coordinator] APT'), false);
  assert.deepEqual(
    resThrow.candidates.map((c) => c.id).sort(),
    ['conv-a-cand-by-proj', 'conv-a-cand-by-ws'],
    'Must strictly isolate to Project A sessions and exclude Project B / unattributed sessions',
  );

  // 2. Fallback when ListConversations({ projectId }) returns empty array []
  listMode = 'empty_on_proj';
  const resEmpty = await listCoordinatorCandidates({
    workspacePath: repoA,
    coordinatorId: 'conv-a-coord',
    conversationId: 'conv-b-foreign-proj', // cross-project hostConvId must ALSO be filtered out!
  });
  assert.deepEqual(
    resEmpty.candidates.map((c) => c.id).sort(),
    ['conv-a-cand-by-proj', 'conv-a-cand-by-ws'],
  );

  // 3. Workspace-only project (no projectId) strictly matches workspaceUris and rejects other projects & mystery sessions
  const resLocal = await listCoordinatorCandidates({
    workspacePath: repoLocal,
    coordinatorId: 'conv-local-coord',
  });
  assert.deepEqual(
    resLocal.candidates.map((c) => c.id),
    ['conv-local-match'],
  );
});

test('Issue #35 Frontend VM: unified ID validation, host entry guards, create_and_rebind modal flow, empty/placeholder select, old-coord hint, and capability downgrade', async () => {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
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

  const makeMockEl = (id) => {
    const listeners = {};
    const classes = new Set();
    const el = {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      textContent: '',
      title: '',
      placeholder: '',
      options: [],
      selectedIndex: -1,
      _value: '',
      _innerHTML: '',
      get value() {
        return this._value;
      },
      set value(v) {
        const s = String(v ?? '');
        if (id === 'pt-modal-rebind-select') {
          const idx = this.options.findIndex((o) => o.value === s);
          if (idx >= 0) {
            this._value = s;
            this.selectedIndex = idx;
          }
        } else {
          this._value = s;
        }
      },
      get innerHTML() {
        return this._innerHTML;
      },
      set innerHTML(v) {
        this._innerHTML = String(v || '');
        if (id === 'pt-modal-rebind-select') {
          const opts = [];
          const re = /<option\s+value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi;
          let m;
          while ((m = re.exec(this._innerHTML)) !== null) {
            opts.push({ value: m[1], text: m[2] });
          }
          this.options = opts;
          this.selectedIndex = opts.length > 0 ? 0 : -1;
          this._value = opts.length > 0 ? opts[0].value : '';
        }
      },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
      },
      addEventListener: (ev, fn) => {
        (listeners[ev] ||= []).push(fn);
      },
      dispatchEvent: (ev, extra = {}) => {
        for (const fn of listeners[ev] || []) {
          fn({ preventDefault: () => {}, stopPropagation: () => {}, ...extra });
        }
      },
      click: () => {
        for (const fn of listeners.click || []) fn({ preventDefault: () => {}, stopPropagation: () => {} });
      },
      focus: () => {},
    };
    return el;
  };

  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeMockEl(id));
    return els.get(id);
  };
  for (const id of [
    'pt-modal-backdrop',
    'pt-modal-title',
    'pt-modal-close',
    'pt-modal-thread',
    'pt-modal-wt-info',
    'pt-modal-rebind-box',
    'pt-modal-batch-list',
    'lbl-rebind-old',
    'val-rebind-old',
    'lbl-rebind-new',
    'val-rebind-new',
    'pt-rebind-hint',
    'pt-rebind-create-box',
    'lbl-rebind-create-title',
    'lbl-rebind-create-desc',
    'btn-pt-modal-rebind-create',
    'pt-rebind-select-wrap',
    'lbl-rebind-select',
    'pt-modal-rebind-select',
    'pt-rebind-empty-candidates',
    'lbl-rebind-input',
    'pt-modal-rebind-input',
    'pt-modal-warn',
    'pt-modal-remove-row',
    'pt-modal-remove-wt',
    'lbl-modal-remove-wt',
    'pt-modal-branch-row',
    'pt-modal-del-branch',
    'lbl-modal-del-branch',
    'pt-modal-force-row',
    'pt-modal-force-wt',
    'lbl-modal-force-wt',
    'pt-modal-err',
    'pt-modal-codex-copy-row',
    'pt-modal-cancel',
    'pt-modal-confirm',
  ]) {
    getEl(id);
  }

  const fnCode = [
    'isValidConversationIdFormat',
    'normalizeValidConversationId',
    'resetScopeOnConversationChange',
    'computeCoordinatorUiState',
    'getCoordinatorUiState',
    'shortConvId',
    'getSwitchableHostConvId',
    'syncModalConfirmButton',
    'resetExtraModalBoxes',
    'closePtModal',
    'validateRebindTargetId',
    'syncRebindModalPreview',
    'syncRebindCreateBoxUi',
    'populateRebindCandidateSelect',
    'triggerCreateAndRebindCoordinator',
    'openRebindCoordinatorModal',
    'supportsCreateAndRebindCoordinator',
  ]
    .map((n) => extractFunctionSource(appJs, n))
    .join('\n');

  const postCalls = [];
  const toasts = [];
  const popouts = [];
  let refreshCount = 0;
  let nextCandidateResp = { ok: true, activeThreadCount: 1, candidates: [] };
  let nextPostHandler = async () => ({ ok: true });

  const ctx = {
    URLSearchParams,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    Number,
    Error,
    Promise,
    JSON,
    document: { getElementById: getEl },
  };

  const hostEntryStart = appJs.indexOf('const readRawSidecarConvId = () =>');
  const hostEntryEnd = appJs.indexOf('const doFetch =', hostEntryStart);

  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    const API_READ_TIMEOUT_MS = 10000;
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let serverCapabilities = new Set(['rebind_coordinator', 'create_and_rebind_coordinator', 'coordinator_candidates']);
    let window = { sidecar: { conversationId: '' } };
    let params = new URLSearchParams('');
    let lastSdkConvId = '';
    let eventHostConvId = '';
    let lastHostConvId = '';
    let hostProjectId = '';
    let workspace = '/repo-a';
    let activeScopeKey = '/repo-a';
    let scopeEpoch = 1;
    let lastSnapScopeEpoch = 1;
    let manualPopoutConvId = '';
    let lastBoardKey = '';
    let openThreadId = '';
    let loadedSettingsData = { ok: true };
    let settingsScreenOpen = false;
    let settingsDirtyByUser = false;
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    let activeModalCtx = null;
    let lastSnap = {
      scopeKey: '/repo-a',
      coordinator: { conversationId: 'conv-old-coord', title: '[Coordinator] APT' },
      threads: [{ threadId: 'thr-1', conversationId: 'conv-w-1', archived: false }],
    };
    ${appJs.slice(hostEntryStart, hostEntryEnd)}
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
    const elModalBatchList = document.getElementById('pt-modal-batch-list');
    const elLblRebindOld = document.getElementById('lbl-rebind-old');
    const elValRebindOld = document.getElementById('val-rebind-old');
    const elLblRebindNew = document.getElementById('lbl-rebind-new');
    const elValRebindNew = document.getElementById('val-rebind-new');
    const elRebindHint = document.getElementById('pt-rebind-hint');
    const elRebindCreateBox = document.getElementById('pt-rebind-create-box');
    const elLblRebindCreateTitle = document.getElementById('lbl-rebind-create-title');
    const elLblRebindCreateDesc = document.getElementById('lbl-rebind-create-desc');
    const elBtnRebindCreate = document.getElementById('btn-pt-modal-rebind-create');
    const elRebindSelectWrap = document.getElementById('pt-rebind-select-wrap');
    const elLblRebindSelect = document.getElementById('lbl-rebind-select');
    const elModalRebindSelect = document.getElementById('pt-modal-rebind-select');
    const elRebindEmptyCandidates = document.getElementById('pt-rebind-empty-candidates');
    const elLblRebindInput = document.getElementById('lbl-rebind-input');
    const elModalRebindInput = document.getElementById('pt-modal-rebind-input');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalDelBranch = document.getElementById('pt-modal-del-branch');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalCodexCopyRow = document.getElementById('pt-modal-codex-copy-row');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const resolveBoardHeaderDisplay = () => ({ goalTitle: 'APT', panelTitle: 'APT' });
    const stripCoordinatorPrefix = (s) => String(s || '').replace(/^\\[Coordinator\\]\\s*/i, '').trim();
    const buildScopePayload = (extra = {}) => ({ workspace, conversationId: getHostConvId(), ...extra });
    const inspectServerInfo = () => {};
    const markStaleBackendMismatch = () => {};
    const clearToast = () => {};
    const isSettingsDraftDirty = () => false;
    const loadSettingsData = () => {};
    const refreshBoard = async () => { _refreshed(); };
    const popoutToMainCanvas = (id) => { _popout(id); };
    const flashToast = (msg, tone) => { _toast({ msg, tone }); };
    const fetchJsonWithTimeout = async () => ({ status: 200, data: _getCandidates() });
    const postApi = async (postPath, getPath, payload, options) => {
      _postCalls.push({ postPath, getPath, payload, options });
      return _postHandler(postPath, payload, options);
    };
    ${fnCode}
    this.api = {
      setLocale: (l) => { curLocale = l; },
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      setSidecarConv: (id) => { window.sidecar.conversationId = id; },
      setParamConv: (id) => { params = new URLSearchParams(id ? 'conversationId=' + encodeURIComponent(id) : ''); },
      readRawSidecarConvId,
      readParamConvId,
      getHostConvId,
      resetScopeOnConversationChange,
      validateRebindTargetId,
      syncRebindModalPreview,
      populateRebindCandidateSelect,
      openRebindCoordinatorModal,
      triggerCreateAndRebindCoordinator,
      getModalCtx: () => activeModalCtx,
      setLastHostOnCoord: () => {
        window.sidecar.conversationId = 'conv-old-coord';
        eventHostConvId = '';
        lastSdkConvId = '';
      },
    };
    `,
    Object.assign(ctx, {
      _postCalls: postCalls,
      _toast: (x) => toasts.push(x),
      _popout: (id) => popouts.push(id),
      _refreshed: () => { refreshCount += 1; },
      _getCandidates: () => nextCandidateResp,
      _postHandler: (...args) => nextPostHandler(...args),
    }),
  );

  // 1. Host conversationId readers reject whitespace titles & overlong strings
  ctx.api.setSidecarConv('[Coordinator] APT');
  assert.equal(ctx.api.readRawSidecarConvId(), '');
  ctx.api.setSidecarConv('');
  ctx.api.setParamConv('[Coordinator] APT');
  assert.equal(ctx.api.readParamConvId(), '');
  assert.equal(ctx.api.getHostConvId(), '');
  ctx.api.resetScopeOnConversationChange('bad id\nwith whitespace');
  assert.equal(ctx.api.getHostConvId(), '');
  ctx.api.setParamConv('x'.repeat(201));
  assert.equal(ctx.api.readParamConvId(), '');

  // 2. validateRebindTargetId blocks "[Coordinator] APT" with localized message in all 3 locales
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    ctx.api.setLocale(loc);
    const badCheck = ctx.api.validateRebindTargetId('[Coordinator] APT', 'conv-old-coord');
    assert.equal(badCheck.ok, false);
    assert.ok(badCheck.error.length > 0);
    assert.equal(badCheck.error.includes('\u00b7'), false);
  }
  ctx.api.setLocale('zh-CN');

  // 3. Staying on old Coordinator -> hint stays visible (NOT hidden!), empty candidates show friendly guide, create box visible
  ctx.api.setLastHostOnCoord();
  nextCandidateResp = { ok: true, activeThreadCount: 1, candidates: [] };
  ctx.api.openRebindCoordinatorModal();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(getEl('pt-rebind-hint').hidden, false, 'Staying on old Coordinator must show guidance hint');
  assert.equal(getEl('pt-rebind-hint').classList.contains('is-guide'), true);
  assert.equal(getEl('pt-rebind-create-box').hidden, false);
  assert.equal(getEl('pt-rebind-select-wrap').hidden, true);
  assert.equal(getEl('pt-rebind-empty-candidates').hidden, false);
  assert.match(getEl('pt-rebind-empty-candidates').textContent, /一键新建总控会话并切换/);

  // Entering "[Coordinator] APT" shows real-time error and disables Confirm Switch
  getEl('pt-modal-rebind-input').value = '[Coordinator] APT';
  ctx.api.syncRebindModalPreview({ showEmptyError: false });
  assert.equal(getEl('pt-modal-err').hidden, false);
  assert.match(getEl('pt-modal-err').textContent, /不能包含空格|会话标题/);
  assert.equal(getEl('pt-modal-confirm').disabled, true);
  getEl('pt-modal-rebind-input').value = '';
  ctx.api.syncRebindModalPreview({ showEmptyError: false });

  // 4. Non-empty candidates + empty input -> select defaults to top placeholder (index 0, value=""), NOT "__manual__"
  nextCandidateResp = {
    ok: true,
    activeThreadCount: 1,
    candidates: [
      { id: 'conv-cand-1', title: 'Candidate 1', isCurrentHost: false, isRetired: false },
    ],
  };
  ctx.api.openRebindCoordinatorModal();
  await new Promise((r) => setTimeout(r, 15));
  const sel = getEl('pt-modal-rebind-select');
  assert.equal(getEl('pt-rebind-select-wrap').hidden, false);
  assert.equal(getEl('pt-rebind-empty-candidates').hidden, true);
  assert.equal(sel.selectedIndex, 0, 'Must select top placeholder instead of last manual option');
  assert.equal(sel.value, '');
  assert.equal(sel.options[sel.options.length - 1].value, '__manual__');

  // 5. One-click Create New Coordinator & Switch: write-safe options, anti-reentrancy, action validation, popoutToMainCanvas
  let resolveSlowPost = null;
  postCalls.length = 0;
  nextPostHandler = () =>
    new Promise((resolve) => {
      resolveSlowPost = resolve;
    });
  const pCreate1 = ctx.api.triggerCreateAndRebindCoordinator();
  assert.equal(getEl('btn-pt-modal-rebind-create').disabled, true);
  assert.equal(getEl('pt-modal-confirm').disabled, true);
  // Second concurrent click while busy is ignored
  await ctx.api.triggerCreateAndRebindCoordinator();
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].postPath, '/api/create_and_rebind_coordinator');
  assert.deepEqual(JSON.parse(JSON.stringify(postCalls[0].options)), {
    timeoutMs: 0,
    allowGetFallback: false,
    expectServerInfo: true,
  });

  // Missing res.action must fail closed and show error (even when input holds a valid ID!)
  getEl('pt-modal-rebind-input').value = 'conv-valid-keep-err';
  resolveSlowPost({ ok: true, coordinatorId: 'conv-missing-action' });
  await pCreate1;
  assert.equal(getEl('pt-modal-err').hidden, false, 'Backend error must not be cleared when input has valid format');
  assert.equal(getEl('pt-modal-confirm').disabled, false, 'Confirm button restores enabled for valid manual input');
  assert.equal(getEl('btn-pt-modal-rebind-create').disabled, false);
  assert.equal(popouts.length, 0);
  getEl('pt-modal-rebind-input').value = '';

  // Healthy response with action: 'create_and_rebind_coordinator'
  postCalls.length = 0;
  nextPostHandler = async () => ({
    ok: true,
    action: 'create_and_rebind_coordinator',
    coordinatorId: 'conv-new-created-uuid',
    migratedCount: 1,
  });
  await ctx.api.triggerCreateAndRebindCoordinator();
  assert.equal(getEl('pt-modal-backdrop').hidden, true);
  assert.equal(refreshCount, 1);
  assert.deepEqual(popouts, ['conv-new-created-uuid']);
  assert.match(toasts.at(-1).msg, /已新建总控会话并切换/);

  // 6. Capability downgrade (rev < 18 without create_and_rebind_coordinator): hides create box, shows legacy empty hint, blocks POST
  ctx.api.setCapabilities(['rebind_coordinator', 'coordinator_candidates']);
  nextCandidateResp = { ok: true, activeThreadCount: 1, candidates: [] };
  ctx.api.openRebindCoordinatorModal();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getEl('pt-rebind-create-box').hidden, true);
  assert.match(getEl('pt-rebind-empty-candidates').textContent, /换绑当前/);
  const callsBeforeUnsupported = postCalls.length;
  await ctx.api.triggerCreateAndRebindCoordinator();
  assert.equal(postCalls.length, callsBeforeUnsupported);
  assert.equal(getEl('pt-modal-err').hidden, false);

  // 7. Static check on window.sidecar.onConversationChange guard in app.js
  assert.match(
    appJs,
    /window\.sidecar\.onConversationChange\([\s\S]*?normalizeValidConversationId\(rawNext\)[\s\S]*?resetScopeOnConversationChange\(nextId\)/,
  );
});

test('Issue #35 review P1-3, P2-1 & P2-3 Backend: hostConvId & unfiltered LS filtering, bidirectional CreateConversation fallback + auth fail-closed, and concurrent rebindCoordinator conflict guard', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-issue35-rev-be-');
  const repoA = join(tempRoot, 'rev-repo-a');
  mkdirSync(repoA, { recursive: true });
  const keyA = normalizeKey(repoA);

  let createErrMode = ''; // '' | 'key_unknown' | 'cannot_find' | 'no_field_named' | 'auth_401'
  const createBodies = [];
  let releaseSlowGetC = null;
  const slowGetCPause = new Promise((r) => {
    releaseSlowGetC = r;
  });

  const lsConvs = new Map([
    [
      'conv-coord-a',
      {
        id: 'conv-coord-a',
        annotations: { title: '[Coordinator] Rev A' },
        metadata: { projectId: 'proj-rev-a' },
      },
    ],
    [
      'conv-a-ok',
      {
        id: 'conv-a-ok',
        annotations: { title: 'Healthy Candidate A' },
        metadata: { projectId: 'proj-rev-a' },
      },
    ],
    [
      'conv-host-archived',
      {
        id: 'conv-host-archived',
        annotations: { title: 'Archived Chat', archived: true },
        metadata: { projectId: 'proj-rev-a' },
      },
    ],
    [
      'conv-host-tagged-worker',
      {
        id: 'conv-host-tagged-worker',
        annotations: { title: 'Worker Tag Chat', tags: ['project-thread'] },
        metadata: { projectId: 'proj-rev-a' },
      },
    ],
    [
      'conv-mystery-unscoped',
      {
        id: 'conv-mystery-unscoped',
        annotations: { title: 'Unattributed Chat From Broken Project Filter' },
        metadata: {},
      },
    ],
    [
      'conv-fast-b',
      {
        id: 'conv-fast-b',
        annotations: { title: 'Fast B' },
        metadata: { projectId: 'proj-rev-a' },
      },
    ],
    [
      'conv-slow-c',
      {
        id: 'conv-slow-c',
        annotations: { title: 'Slow C' },
        metadata: { projectId: 'proj-rev-a' },
      },
    ],
  ]);
  const lsUpdatedIds = [];

  const lsServer = http.createServer(async (req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', async () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createBodies.push(payload);
        if (payload.workspaceUris && createErrMode) {
          if (createErrMode === 'auth_401') {
            res.statusCode = 401;
            res.end(JSON.stringify({ message: 'HTTP 401 unauthorized even on workspaceUris' }));
            return;
          }
          res.statusCode = 400;
          const msg =
            createErrMode === 'key_unknown'
              ? 'invalid json: key "workspaceUris" is unknown'
              : createErrMode === 'cannot_find'
                ? 'proto: (workspaceUris): Cannot find field'
                : 'jsonpb: no field named conversationGroupId';
          res.end(JSON.stringify({ message: msg }));
          return;
        }
        const createdId = `conv-created-fallback-${createBodies.length}`;
        const createdConv = {
          id: createdId,
          annotations: { title: payload.title || '[Coordinator] Fallback' },
          metadata: { projectId: payload.projectId || 'proj-rev-a' },
        };
        lsConvs.set(createdId, createdConv);
        res.end(JSON.stringify({ conversation: createdConv }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (payload.conversationId === 'conv-slow-c') {
          await slowGetCPause;
        }
        const hit = lsConvs.get(payload.conversationId);
        if (!hit) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: hit }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        // Buggy LS ignores payload.projectId filter and returns non-empty array including unscoped conv!
        res.end(JSON.stringify({ conversations: [...lsConvs.values()] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        lsUpdatedIds.push(payload.conversationId);
        res.end('{}');
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-rev-be';
  t.after(() => new Promise((r) => lsServer.close(r)));

  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-coord-a',
    retiredCoordinatorIds: ['conv-retired-a'],
    projectId: 'proj-rev-a',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] Rev A',
  };
  saveRegistry(reg);

  // [P1-3] hostConvId as archived / project-thread / 404 notFound must ALL be excluded, AND unscoped sessions excluded even when ListConversations({ projectId }) returns non-empty!
  for (const badHostId of ['conv-host-archived', 'conv-host-tagged-worker', 'conv-404-ghost']) {
    const cands = await listCoordinatorCandidates({
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      conversationId: badHostId,
    });
    const ids = cands.candidates.map((c) => c.id);
    assert.equal(ids.includes(badHostId), false, `Must exclude hostConvId=${badHostId}`);
    assert.equal(ids.includes('conv-mystery-unscoped'), false, 'Must exclude unscoped session even on non-empty ListConversations');
    assert.equal(ids.includes('conv-a-ok'), true);
  }

  // [P2-1] CreateConversation bidirectional unknown-field retry & fail-closed 401
  for (const mode of ['key_unknown', 'cannot_find', 'no_field_named']) {
    createBodies.length = 0;
    createErrMode = mode;
    const conv = await createConversation({
      projectId: 'proj-rev-a',
      workspacePath: repoA,
      conversationGroupId: 'grp-1',
      title: '[Coordinator] Fallback Test',
    });
    assert.match(conv.id, /^conv-created-fallback-\d+$/);
    assert.equal(createBodies.length, 2, `Mode ${mode} should retry without optional fields`);
    assert.ok(Array.isArray(createBodies[0].workspaceUris));
    assert.equal(createBodies[1].workspaceUris, undefined);
    assert.equal(createBodies[1].conversationGroupId, undefined);
  }

  createBodies.length = 0;
  createErrMode = 'auth_401';
  await assert.rejects(
    () =>
      createConversation({
        projectId: 'proj-rev-a',
        workspacePath: repoA,
        conversationGroupId: 'grp-1',
        title: '[Coordinator] Auth Fail Test',
      }),
    /401|unauthorized/i,
  );
  assert.equal(createBodies.length, 1, 'Auth error 401 must fail closed without retrying');

  // [P2-3] Stale explicit coordinatorId fails fast AND concurrent TOCTOU fails atomically inside mutateRegistry
  await assert.rejects(
    () =>
      rebindCoordinator({
        workspacePath: repoA,
        coordinatorId: 'conv-stale-wrong',
        newCoordinatorId: 'conv-a-ok',
      }),
    /has changed/,
  );

  lsUpdatedIds.length = 0;
  const pRebindSlow = rebindCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    newCoordinatorId: 'conv-slow-c',
  });
  await new Promise((r) => setTimeout(r, 25));
  const fastWin = await rebindCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    newCoordinatorId: 'conv-fast-b',
  });
  assert.equal(fastWin.ok, true);
  assert.equal(fastWin.coordinatorId, 'conv-fast-b');

  releaseSlowGetC();
  await assert.rejects(() => pRebindSlow, /changed concurrently/);
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[keyA].conversationId, 'conv-fast-b');
  assert.equal(lsUpdatedIds.includes('conv-slow-c'), false, 'UpdateConversation must never run for rejected concurrent rebind');

  // [P1-2] Backend createAndRebindCoordinator keeps fail-closed rejection if retired conversationId IS passed, while stripped conversationId='' succeeds
  createErrMode = '';
  await assert.rejects(
    () =>
      createAndRebindCoordinator({
        workspacePath: repoA,
        coordinatorId: 'conv-fast-b',
        conversationId: 'conv-coord-a',
      }),
    /retired/i,
  );
  const okStrippedCreate = await createAndRebindCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-fast-b',
    conversationId: '',
  });
  assert.equal(okStrippedCreate.ok, true);
  assert.equal(okStrippedCreate.action, 'create_and_rebind_coordinator');
});

test('Issue #35 review P1-1, P1-2, P2-2 & P2-3 Frontend VM: cross-project epoch guards on create/rebind, board-write hostConvId stripping on retired/foreign views, resetScopeOnConversationChange fallback, and slow candidate error preservation', async () => {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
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

  const els = new Map();
  const makeMockEl = (id) => {
    const listeners = {};
    const classes = new Set();
    return {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      textContent: '',
      title: '',
      placeholder: '',
      options: [],
      selectedIndex: -1,
      _value: '',
      _innerHTML: '',
      get value() {
        return this._value;
      },
      set value(v) {
        this._value = String(v ?? '');
      },
      get innerHTML() {
        return this._innerHTML;
      },
      set innerHTML(v) {
        this._innerHTML = String(v || '');
        if (id === 'pt-modal-rebind-select') {
          const opts = [];
          const re = /<option\s+value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi;
          let m;
          while ((m = re.exec(this._innerHTML)) !== null) {
            opts.push({ value: m[1], text: m[2] });
          }
          this.options = opts;
          this.selectedIndex = opts.length > 0 ? 0 : -1;
          this._value = opts.length > 0 ? opts[0].value : '';
        }
      },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      addEventListener: (ev, fn) => {
        (listeners[ev] ||= []).push(fn);
      },
      click: async () => {
        for (const fn of listeners.click || []) {
          await fn({ preventDefault: () => {}, stopPropagation: () => {} });
        }
      },
      focus: () => {},
    };
  };
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeMockEl(id));
    return els.get(id);
  };
  for (const id of [
    'pt-modal-backdrop',
    'pt-modal-title',
    'pt-modal-close',
    'pt-modal-thread',
    'pt-modal-wt-info',
    'pt-modal-rebind-box',
    'pt-modal-batch-list',
    'lbl-rebind-old',
    'val-rebind-old',
    'lbl-rebind-new',
    'val-rebind-new',
    'pt-rebind-hint',
    'pt-rebind-create-box',
    'lbl-rebind-create-title',
    'lbl-rebind-create-desc',
    'btn-pt-modal-rebind-create',
    'pt-rebind-select-wrap',
    'lbl-rebind-select',
    'pt-modal-rebind-select',
    'pt-rebind-empty-candidates',
    'lbl-rebind-input',
    'pt-modal-rebind-input',
    'pt-modal-warn',
    'pt-modal-remove-row',
    'pt-modal-remove-wt',
    'pt-modal-branch-row',
    'pt-modal-del-branch',
    'pt-modal-force-row',
    'pt-modal-force-wt',
    'pt-modal-err',
    'pt-modal-codex-copy-row',
    'pt-modal-cancel',
    'pt-modal-confirm',
    'migration-transition-banner',
    'lbl-mig-title',
    'lbl-mig-desc',
    'btn-mig-dismiss',
    'btn-mig-rebind',
  ]) {
    getEl(id);
  }

  const fnCode = [
    'isValidConversationIdFormat',
    'normalizeValidConversationId',
    'getEffectiveScopeProjectId',
    'buildScopePayload',
    'resetScopeOnConversationChange',
    'computeCoordinatorUiState',
    'getCoordinatorUiState',
    'shortConvId',
    'getSwitchableHostConvId',
    'syncModalConfirmButton',
    'resetExtraModalBoxes',
    'closePtModal',
    'validateRebindTargetId',
    'syncRebindModalPreview',
    'syncRebindCreateBoxUi',
    'populateRebindCandidateSelect',
    'triggerCreateAndRebindCoordinator',
    'openRebindCoordinatorModal',
    'supportsCreateAndRebindCoordinator',
    'supportsMigrationTransitionNotice',
    'dismissMigrationTransitionNotice',
  ]
    .map((n) => extractFunctionSource(appJs, n))
    .join('\n');

  const confirmStart = appJs.indexOf("elModalConfirm.addEventListener('click', async () => {");
  const confirmEnd = appJs.indexOf('  function handleChatInputKeydown', confirmStart);
  assert.ok(confirmStart > 0 && confirmEnd > confirmStart);
  const confirmHandlerSrc = appJs.slice(confirmStart, confirmEnd);

  const hostEntryStart = appJs.indexOf('const readRawSidecarConvId = () =>');
  const hostEntryEnd = appJs.indexOf('const doFetch =', hostEntryStart);

  const postCalls = [];
  const fetchCalls = [];
  const toasts = [];
  const popouts = [];
  let refreshCount = 0;
  let loadSettingsCount = 0;
  let nextFetchPromise = () => Promise.resolve({ status: 200, data: { ok: true, activeThreadCount: 1, candidates: [] } });
  let nextPostHandler = async () => ({ ok: true });
  let nextRefreshHandler = async () => { refreshCount += 1; };

  const ctx = {
    URLSearchParams,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    Number,
    Error,
    Promise,
    JSON,
    document: { getElementById: getEl },
  };

  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    const API_READ_TIMEOUT_MS = 10000;
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let serverCapabilities = new Set(['rebind_coordinator', 'create_and_rebind_coordinator', 'coordinator_candidates', 'migration_transition_notice']);
    let window = { sidecar: { conversationId: '' } };
    let params = new URLSearchParams('');
    let lastSdkConvId = '';
    let eventHostConvId = '';
    let lastHostConvId = '';
    let hostProjectId = '';
    let workspace = '/repo-a';
    let activeScopeKey = '/repo-a';
    let scopeEpoch = 1;
    let lastSnapScopeEpoch = 1;
    let manualPopoutConvId = 'conv-init-pop';
    let lastBoardKey = 'k1';
    let openThreadId = '';
    let loadedSettingsData = { ok: true };
    let settingsScreenOpen = false;
    let settingsDirtyByUser = false;
    let migrationDismissInFlight = false;
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    let activeModalCtx = null;
    let lastSnap = {
      scopeKey: '/repo-a',
      projectId: 'proj-a',
      coordinator: { conversationId: 'conv-coord-active-a', projectId: 'proj-a', title: '[Coordinator] Repo A' },
      threads: [{ threadId: 'thr-1', conversationId: 'conv-w-1', archived: false }],
    };
    ${appJs.slice(hostEntryStart, hostEntryEnd)}
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
    const elModalBatchList = document.getElementById('pt-modal-batch-list');
    const elLblRebindOld = document.getElementById('lbl-rebind-old');
    const elValRebindOld = document.getElementById('val-rebind-old');
    const elLblRebindNew = document.getElementById('lbl-rebind-new');
    const elValRebindNew = document.getElementById('val-rebind-new');
    const elRebindHint = document.getElementById('pt-rebind-hint');
    const elRebindCreateBox = document.getElementById('pt-rebind-create-box');
    const elLblRebindCreateTitle = document.getElementById('lbl-rebind-create-title');
    const elLblRebindCreateDesc = document.getElementById('lbl-rebind-create-desc');
    const elBtnRebindCreate = document.getElementById('btn-pt-modal-rebind-create');
    const elRebindSelectWrap = document.getElementById('pt-rebind-select-wrap');
    const elLblRebindSelect = document.getElementById('lbl-rebind-select');
    const elModalRebindSelect = document.getElementById('pt-modal-rebind-select');
    const elRebindEmptyCandidates = document.getElementById('pt-rebind-empty-candidates');
    const elLblRebindInput = document.getElementById('lbl-rebind-input');
    const elModalRebindInput = document.getElementById('pt-modal-rebind-input');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalDelBranch = document.getElementById('pt-modal-del-branch');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalCodexCopyRow = document.getElementById('pt-modal-codex-copy-row');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const resolveBoardHeaderDisplay = () => ({ goalTitle: 'APT', panelTitle: 'APT' });
    const stripCoordinatorPrefix = (s) => String(s || '').replace(/^\\[Coordinator\\]\\s*/i, '').trim();
    const inspectServerInfo = () => {};
    const markStaleBackendMismatch = () => {};
    const clearToast = () => {};
    const isSettingsDraftDirty = () => false;
    const loadSettingsData = () => { _incLoadSettings(); };
    const refreshBoard = async (f) => { await _refreshHandler(f); };
    const popoutToMainCanvas = (id) => { _popout(id); };
    const flashToast = (msg, tone) => { _toast({ msg, tone }); };
    const renderBoard = (snap) => { lastSnap = snap; };
    const fetchJsonWithTimeout = async (url) => { _fetchCalls.push(url); return _fetchHandler(url); };
    const postApi = async (postPath, getPath, payload, options) => {
      _postCalls.push({ postPath, getPath, payload, options });
      return _postHandler(postPath, payload, options);
    };
    ${fnCode}
    ${confirmHandlerSrc}
    this.api = {
      setState: (p) => {
        if ('workspace' in p) workspace = p.workspace;
        if ('activeScopeKey' in p) activeScopeKey = p.activeScopeKey;
        if ('hostProjectId' in p) hostProjectId = p.hostProjectId;
        if ('scopeEpoch' in p) scopeEpoch = p.scopeEpoch;
        if ('lastSnapScopeEpoch' in p) lastSnapScopeEpoch = p.lastSnapScopeEpoch;
        if ('manualPopoutConvId' in p) manualPopoutConvId = p.manualPopoutConvId;
        if ('lastBoardKey' in p) lastBoardKey = p.lastBoardKey;
        if ('loadedSettingsData' in p) loadedSettingsData = p.loadedSettingsData;
        if ('activeModalCtx' in p) activeModalCtx = p.activeModalCtx;
        if ('lastSnap' in p) lastSnap = p.lastSnap;
        if ('sidecarConv' in p) window.sidecar.conversationId = p.sidecarConv;
        if ('eventHostConvId' in p) eventHostConvId = p.eventHostConvId;
        if ('lastSdkConvId' in p) lastSdkConvId = p.lastSdkConvId;
      },
      getState: () => ({
        scopeEpoch,
        manualPopoutConvId,
        lastBoardKey,
        loadedSettingsData,
        activeModalCtx,
        hostConvId: getHostConvId(),
        liveHostConvId: getLiveHostConvId(),
      }),
      buildScopePayload,
      resetScopeOnConversationChange,
      openRebindCoordinatorModal,
      triggerCreateAndRebindCoordinator,
      dismissMigrationTransitionNotice,
    };
    `,
    Object.assign(ctx, {
      _postCalls: postCalls,
      _fetchCalls: fetchCalls,
      _toast: (x) => toasts.push(x),
      _popout: (id) => popouts.push(id),
      _incLoadSettings: () => { loadSettingsCount += 1; },
      _fetchHandler: (...args) => nextFetchPromise(...args),
      _postHandler: (...args) => nextPostHandler(...args),
      _refreshHandler: (...args) => nextRefreshHandler(...args),
    }),
  );

  // [P2-2] resetScopeOnConversationChange('') and invalid title clear stale eventHostConvId so getLiveHostConvId falls back to readRawSidecarConvId
  ctx.api.setState({ sidecarConv: 'conv-old-sdk', eventHostConvId: '', lastSdkConvId: 'conv-old-sdk' });
  ctx.api.resetScopeOnConversationChange('conv-old-event');
  assert.equal(ctx.api.getState().liveHostConvId, 'conv-old-event');
  ctx.api.setState({ sidecarConv: 'conv-live-fallback' });
  ctx.api.resetScopeOnConversationChange('');
  assert.equal(ctx.api.getState().liveHostConvId, 'conv-live-fallback');
  ctx.api.resetScopeOnConversationChange('conv-old-event-2');
  ctx.api.setState({ sidecarConv: '' });
  ctx.api.resetScopeOnConversationChange('[Coordinator] APT');
  assert.equal(ctx.api.getState().liveHostConvId, '');
  assert.equal(ctx.api.getState().hostConvId, '');

  // [P1-2] Board-level writes strip unrelated/retired hostConvId while workspace or workspaceKey/coordinatorId anchors current project
  ctx.api.setState({
    workspace: '/repo-a',
    activeScopeKey: '/repo-a',
    sidecarConv: 'conv-retired-old',
    eventHostConvId: 'conv-retired-old',
    lastSdkConvId: 'conv-retired-old',
    scopeEpoch: 1,
    lastSnapScopeEpoch: 1,
  });
  ctx.api.openRebindCoordinatorModal();
  await new Promise((r) => setTimeout(r, 10));
  const candQuery = new URLSearchParams(fetchCalls.at(-1).split('?')[1]);
  assert.equal(candQuery.get('conversationId'), 'conv-retired-old', 'GET /api/coordinator_candidates retains hostConvId for current-tab tag');

  postCalls.length = 0;
  nextPostHandler = async () => ({
    ok: true,
    action: 'create_and_rebind_coordinator',
    coordinatorId: 'conv-new-1',
    migratedCount: 0,
  });
  await ctx.api.triggerCreateAndRebindCoordinator();
  assert.equal(postCalls[0].payload.conversationId, '', 'triggerCreateAndRebindCoordinator must strip retired hostConvId');
  assert.equal(postCalls[0].payload.coordinatorId, 'conv-coord-active-a');

  // Foreign session in pure-project mode (!workspace) also strips hostConvId and keeps projectId='proj-a' (not foreign hostProjectId)
  postCalls.length = 0;
  ctx.api.setState({
    workspace: '',
    activeScopeKey: 'project:proj-a',
    hostProjectId: 'proj-b',
    sidecarConv: 'conv-foreign-b',
    eventHostConvId: 'conv-foreign-b',
    lastSdkConvId: 'conv-foreign-b',
    scopeEpoch: 2,
    lastSnapScopeEpoch: 2,
    lastSnap: {
      scopeKey: 'project:proj-a',
      projectId: 'proj-a',
      coordinator: { conversationId: 'conv-coord-active-a', projectId: 'proj-a' },
      threads: [],
    },
  });
  nextPostHandler = async () => ({
    ok: true,
    action: 'migration_notice_dismiss',
    migrationNotice: { visible: false, dismissed: true },
  });
  await ctx.api.dismissMigrationTransitionNotice(getEl('btn-mig-dismiss'));
  assert.equal(postCalls[0].payload.conversationId, '', 'dismissMigrationTransitionNotice must strip foreign hostConvId');
  assert.equal(postCalls[0].payload.projectId, 'proj-a');

  // [P2-3] Slow candidate callback skips updates during busy and preserves visible modal error when input empty
  let resolveSlowCands = null;
  nextFetchPromise = () => new Promise((r) => { resolveSlowCands = r; });
  ctx.api.setState({ workspace: '/repo-a', activeScopeKey: '/repo-a', sidecarConv: '', eventHostConvId: '' });
  ctx.api.openRebindCoordinatorModal();
  getEl('pt-modal-rebind-input').value = '';
  getEl('pt-modal-err').hidden = false;
  getEl('pt-modal-err').textContent = 'Persistent create error';
  ctx.api.getState().activeModalCtx.busy = true;
  resolveSlowCands({ status: 200, data: { ok: true, activeThreadCount: 1, candidates: [{ id: 'conv-x', title: 'X' }] } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.api.getState().activeModalCtx.candidates.length, 0, 'Must skip candidate populate while modalRef.busy is true');
  assert.equal(getEl('pt-modal-err').hidden, false);

  // Now test not busy + empty input & prefilled valid non-empty input + existing error -> error preserved after candidates resolve
  for (const prefill of ['', 'conv-prefilled-valid']) {
    nextFetchPromise = () => new Promise((r) => { resolveSlowCands = r; });
    ctx.api.openRebindCoordinatorModal();
    getEl('pt-modal-rebind-input').value = prefill;
    getEl('pt-modal-err').hidden = false;
    getEl('pt-modal-err').textContent = 'Keep me visible';
    resolveSlowCands({ status: 200, data: { ok: true, activeThreadCount: 2, candidates: [{ id: 'conv-y', title: 'Y' }] } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getEl('pt-modal-err').hidden, false, `Slow candidates callback must preserve visible error when input="${prefill}"`);
    assert.equal(getEl('pt-modal-err').textContent, 'Keep me visible');
  }

  // [P1-1] In-flight scopeEpoch & activeModalCtx race guards on triggerCreateAndRebindCoordinator & elModalConfirm
  // Case A: Switch scope & open new modal while POST /api/create_and_rebind_coordinator is in flight
  let resolveSlowPost = null;
  nextFetchPromise = () => Promise.resolve({ status: 200, data: { ok: true, activeThreadCount: 1, candidates: [] } });
  ctx.api.openRebindCoordinatorModal();
  await new Promise((r) => setTimeout(r, 10));
  ctx.api.setState({ manualPopoutConvId: 'keep-pop', loadedSettingsData: { kept: true }, lastBoardKey: 'keep-bk' });
  popouts.length = 0;
  toasts.length = 0;
  refreshCount = 0;
  nextPostHandler = () => new Promise((r) => { resolveSlowPost = r; });
  const pStaleCreate = ctx.api.triggerCreateAndRebindCoordinator();
  const foreignModal = { mode: 'delete_topic', busy: false };
  ctx.api.setState({ scopeEpoch: 99, activeModalCtx: foreignModal });
  getEl('pt-modal-backdrop').hidden = false;
  resolveSlowPost({ ok: true, action: 'create_and_rebind_coordinator', coordinatorId: 'conv-stale-created', migratedCount: 1 });
  await pStaleCreate;
  assert.equal(ctx.api.getState().activeModalCtx, foreignModal, 'Must NOT close newly opened foreign modal');
  assert.equal(getEl('pt-modal-backdrop').hidden, false);
  assert.equal(ctx.api.getState().manualPopoutConvId, 'keep-pop');
  assert.deepEqual(ctx.api.getState().loadedSettingsData, { kept: true });
  assert.equal(refreshCount, 0);
  assert.deepEqual(popouts, []);
  assert.deepEqual(toasts, []);

  // Case B: Switch scopeEpoch while await refreshBoard(true) is in flight after POST resolved -> must NOT popoutToMainCanvas or toast!
  ctx.api.setState({ scopeEpoch: 100, lastSnapScopeEpoch: 100 });
  ctx.api.openRebindCoordinatorModal();
  await new Promise((r) => setTimeout(r, 10));
  let resolveSlowRefresh = null;
  nextPostHandler = async () => ({
    ok: true,
    action: 'create_and_rebind_coordinator',
    coordinatorId: 'conv-created-mid-refresh',
    migratedCount: 1,
  });
  nextRefreshHandler = () =>
    new Promise((r) => {
      resolveSlowRefresh = r;
    });
  const pMidRefresh = ctx.api.triggerCreateAndRebindCoordinator();
  await new Promise((r) => setTimeout(r, 10));
  ctx.api.setState({ scopeEpoch: 101 });
  resolveSlowRefresh();
  await pMidRefresh;
  assert.deepEqual(popouts, [], 'Must NOT popoutToMainCanvas after scopeEpoch changed during refreshBoard');
  assert.deepEqual(toasts, [], 'Must NOT emit success toast after scopeEpoch changed during refreshBoard');

  // Case C: elModalConfirm rebind_coordinator error/reject after activeModalCtx switched -> must NOT corrupt new modal error UI
  nextRefreshHandler = async () => { refreshCount += 1; };
  ctx.api.setState({ scopeEpoch: 102, lastSnapScopeEpoch: 102 });
  ctx.api.openRebindCoordinatorModal();
  await new Promise((r) => setTimeout(r, 10));
  getEl('pt-modal-rebind-input').value = 'conv-valid-target';
  let rejectSlowConfirm = null;
  nextPostHandler = () => new Promise((_, rej) => { rejectSlowConfirm = rej; });
  const pConfirmRej = getEl('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 10));
  const nextModalCtx = { mode: 'delete_topic', busy: false };
  ctx.api.setState({ scopeEpoch: 103, activeModalCtx: nextModalCtx });
  getEl('pt-modal-err').hidden = true;
  getEl('pt-modal-err').textContent = '';
  getEl('pt-modal-confirm').disabled = true;
  rejectSlowConfirm(new Error('late stale failure'));
  await pConfirmRej;
  assert.equal(getEl('pt-modal-err').hidden, true, 'Late reject must not show error on newly opened modal');
  assert.equal(getEl('pt-modal-confirm').disabled, true, 'Late reject must not alter new modal button state');
  assert.deepEqual(toasts, []);

  // Case D: elModalConfirm rebind_coordinator { ok: true } & { ok: false } after scopeEpoch changed -> must NOT close new modal, refresh, or toast
  for (const staleResp of [
    { ok: true, action: 'rebind_coordinator', migratedCount: 1 },
    { ok: false, error: 'stale server err' },
  ]) {
    ctx.api.setState({ scopeEpoch: 104, lastSnapScopeEpoch: 104, manualPopoutConvId: 'keep-pop-d', loadedSettingsData: { keptD: true } });
    ctx.api.openRebindCoordinatorModal();
    await new Promise((r) => setTimeout(r, 10));
    getEl('pt-modal-rebind-input').value = 'conv-valid-target';
    let resolveConfirm = null;
    nextPostHandler = () => new Promise((res) => { resolveConfirm = res; });
    refreshCount = 0;
    const pConfirm = getEl('pt-modal-confirm').click();
    await new Promise((r) => setTimeout(r, 10));
    const foreign2 = { mode: 'delete_topic', busy: false };
    ctx.api.setState({ scopeEpoch: 105, activeModalCtx: foreign2 });
    getEl('pt-modal-backdrop').hidden = false;
    getEl('pt-modal-err').hidden = true;
    resolveConfirm(staleResp);
    await pConfirm;
    assert.equal(ctx.api.getState().activeModalCtx, foreign2);
    assert.equal(getEl('pt-modal-backdrop').hidden, false);
    assert.equal(getEl('pt-modal-err').hidden, true);
    assert.equal(refreshCount, 0);
    assert.equal(ctx.api.getState().manualPopoutConvId, 'keep-pop-d');
    assert.deepEqual(toasts, []);
  }
});

test('Issue #35 review thr-215 closure: buildScopePayload anchor/conv: exclusion and board/thread write + guard routes strip retired/unrelated hostConvId while dispatch carries active coordinatorId', async () => {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');

  const els = new Map();
  const makeEl = (id) => {
    const listeners = {};
    const el = {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      textContent: '',
      classList: { add: () => {}, remove: () => {}, contains: () => false },
      addEventListener: (ev, fn) => {
        (listeners[ev] ||= []).push(fn);
      },
      click: async () => {
        for (const fn of listeners.click || []) {
          await fn({ currentTarget: el, preventDefault: () => {}, stopPropagation: () => {} });
        }
      },
      closest: () => null,
      focus: () => {},
    };
    return el;
  };
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  };
  for (const id of ['btn-bind', 'btn-submit-dispatch', 'btn-save-mem', 'f-title', 'f-prompt', 'f-branch', 'dispatch-msg']) {
    getEl(id);
  }

  const sliceBetween = (startMarker, endMarker) => {
    const s = appJs.indexOf(startMarker);
    const e = appJs.indexOf(endMarker, s);
    assert.ok(s >= 0 && e > s, `Failed to locate slice: ${startMarker}`);
    return appJs.slice(s, e);
  };

  const fnCode = [
    'isValidConversationIdFormat',
    'normalizeValidConversationId',
    'getEffectiveScopeProjectId',
    'buildScopePayload',
    'handleDecisionActionTrigger',
    'handleDecisionCustomSubmit',
    'requestArchiveThread',
    'buildSlashCatalogScopeKey',
    'loadSlashCatalog',
  ]
    .map((n) => extractFunctionSource(appJs, n))
    .join('\n');

  const bindHandlerSrc = sliceBetween(
    "document.getElementById('btn-bind').addEventListener('click',",
    "  document.getElementById('btn-submit-dispatch')",
  );
  const dispatchHandlerSrc = sliceBetween(
    "document.getElementById('btn-submit-dispatch').addEventListener('click',",
    '  for (const memField of [',
  );
  const saveMemHandlerSrc = sliceBetween(
    "document.getElementById('btn-save-mem').addEventListener('click',",
    "  document.getElementById('btn-reload-mem')",
  );
  const hostEntryStart = appJs.indexOf('const readRawSidecarConvId = () =>');
  const hostEntryEnd = appJs.indexOf('const doFetch =', hostEntryStart);

  const postCalls = [];
  const fetchCalls = [];
  let nextPostRes = { ok: true, action: 'send_coordinator', thread: { threadId: 'thr-900' } };

  const sandbox = {
    URLSearchParams,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    Number,
    JSON,
    Date,
    Promise,
    document: { getElementById: getEl },
  };

  vm.runInNewContext(
    `
    const API_READ_TIMEOUT_MS = 10000;
    let curLocale = 'zh-CN';
    const L = () => ({
      decisionWorking: 'Working',
      decisionCustomEmptyToast: 'empty',
      decisionCustomUnsupportedErr: 'unsupported',
      decisionCustomTooLongToast: () => 'too long',
      decisionAlreadyResolvedToast: 'resolved',
      decisionActionErrToast: 'err',
      decisionSentCoordToast: 'sent',
      decisionCustomSentToast: 'sent',
      decisionDismissedToast: 'dismissed',
      fErrReq: 'req',
      fCreating: 'creating',
      fSubmit: 'submit',
      boundToast: 'bound',
      libSaving: 'saving',
      libSave: 'save',
      libSaved: 'saved',
      memSaveTopicBtn: 'save',
      memSaveErrToast: 'err',
      archiveErrToast: 'err',
    });
    let window = { sidecar: { conversationId: 'conv-retired-host' } };
    let params = new URLSearchParams('');
    let lastSdkConvId = 'conv-retired-host';
    let eventHostConvId = 'conv-retired-host';
    let hostProjectId = 'proj-other';
    let workspace = '/repo-a';
    let activeScopeKey = '/repo-a';
    let scopeEpoch = 1;
    let lastSnapScopeEpoch = 1;
    let lastHasGitRepo = true;
    let manualPopoutConvId = '';
    let lastBoardKey = '';
    let openThreadId = '';
    let openThreadObj = null;
    let dispatchThreadMode = 'worktree';
    let dispatchEngineOverride = '';
    let lastSnap = {
      scopeKey: '/repo-a',
      projectId: 'proj-a',
      coordinator: { conversationId: 'conv-coord-active-a', projectId: 'proj-a' },
      threads: [],
    };
    ${appJs.slice(hostEntryStart, hostEntryEnd)}
    const pendingDecisionIds = new Set();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    let cachedDecisions = [];
    const getLocalizedDecisionDisplay = (d) => ({ title: d.title || '', summary: d.summary || '' });
    const renderDecisionsPanel = () => {};
    const supportsDecisionCustomReply = () => true;
    const MAX_DECISION_CUSTOM_MESSAGE_LEN = 2000;
    const showArchiveResultToast = () => {};
    const syncHostConversationScope = async () => false;
    const refreshBoard = async () => {};
    const flashToast = () => {};
    const openWorktreeModal = () => {};
    const getDispatchThreadMode = () => 'worktree';
    const getDispatchEngine = () => 'antigravity';
    const readDispatchModelValue = () => 'pro';
    const readDispatchReasoningEffortValue = () => '';
    const resetDispatchModelSelect = () => {};
    const populateDispatchModelSelect = () => {};
    const setDrawerOpen = () => {};
    const openThreadPrimary = () => {};
    let elMemEditor = { value: '# Memory' };
    let elMemTopicId = { value: '' };
    let elMemTopicTitle = { value: '' };
    let elMemTopicKeywords = { value: '' };
    let elMemTopicSummary = { value: '' };
    let memoryActiveView = 'index';
    let memoryActiveTopicId = '';
    let memoryActiveTopicData = null;
    let memorySnapshot = null;
    let lastMemoryTopicsKey = '';
    const clearMemoryError = () => {};
    const supportsTopicMemory = () => true;
    const showMemoryError = () => {};
    const setMemoryDirty = () => {};
    const renderMemoryUi = () => {};
    const supportsSlashCommands = () => true;
    let slashCatalogState = { key: '', loading: false, loadedAt: 0, error: '', skills: [], hostCommands: [] };
    let slashCatalogPromise = null;
    let slashMenuOpen = false;
    const renderSlashMenu = () => {};
    const applyLocale = () => {};
    const inspectServerInfo = () => {};
    const fetchJsonWithTimeout = async (url) => { _fetchCalls.push(url); return { data: { ok: true, skills: [], hostCommands: [] } }; };
    const postApi = async (postPath, getPath, payload, options) => {
      _postCalls.push({ postPath, getPath, payload, options });
      return _getNextPostRes(postPath);
    };
    ${fnCode}
    ${bindHandlerSrc}
    ${dispatchHandlerSrc}
    ${saveMemHandlerSrc}
    this.api = {
      setState: (p) => {
        if ('workspace' in p) workspace = p.workspace;
        if ('activeScopeKey' in p) activeScopeKey = p.activeScopeKey;
        if ('hostProjectId' in p) hostProjectId = p.hostProjectId;
        if ('scopeEpoch' in p) scopeEpoch = p.scopeEpoch;
        if ('lastSnapScopeEpoch' in p) lastSnapScopeEpoch = p.lastSnapScopeEpoch;
        if ('lastSnap' in p) lastSnap = p.lastSnap;
        if ('sidecarConv' in p) window.sidecar.conversationId = p.sidecarConv;
        if ('eventHostConvId' in p) eventHostConvId = p.eventHostConvId;
        if ('lastSdkConvId' in p) lastSdkConvId = p.lastSdkConvId;
      },
      buildScopePayload,
      handleDecisionActionTrigger,
      handleDecisionCustomSubmit,
      requestArchiveThread,
      loadSlashCatalog,
    };
    `,
    Object.assign(sandbox, {
      _postCalls: postCalls,
      _fetchCalls: fetchCalls,
      _getNextPostRes: (p) =>
        p === '/api/dispatch'
          ? { ok: true, thread: { threadId: 'thr-900' } }
          : p === '/api/memory_save'
            ? { ok: true, action: 'save_index' }
            : nextPostRes,
    }),
  );

  // 1. buildScopePayload anchor/conv: rules
  // (a) With stripUnmatchedHostConv=true and workspace anchor, strips retired hostConvId even when explicit coordinatorId omitted
  const strippedWsPayload = sandbox.api.buildScopePayload({ mode: 'replace' }, { stripUnmatchedHostConv: true });
  assert.equal(strippedWsPayload.conversationId, '');
  // (b) Without stripUnmatchedHostConv (reads/init), hostConvId stays preserved
  const unstrippedPayload = sandbox.api.buildScopePayload({ mode: 'read' });
  assert.equal(unstrippedPayload.conversationId, 'conv-retired-host');
  // (c) Standalone unbound conv: scope (no workspace, no bound coordinator, no boardProjectId) keeps conversationId even with stripUnmatchedHostConv=true!
  sandbox.api.setState({
    workspace: '',
    activeScopeKey: 'conv:conv-solo-1',
    hostProjectId: '',
    sidecarConv: 'conv-solo-1',
    eventHostConvId: 'conv-solo-1',
    lastSdkConvId: 'conv-solo-1',
    lastSnap: { scopeKey: 'conv:conv-solo-1', projectId: '', coordinator: null, threads: [] },
  });
  const convScopePayload = sandbox.api.buildScopePayload({ threadId: 'thr-1' }, { stripUnmatchedHostConv: true });
  assert.equal(convScopePayload.conversationId, 'conv-solo-1', 'Unbound conv: scope must NEVER strip conversationId');

  // 2. Restore repo-a anchored board while main window is on retired host 'conv-retired-host'
  sandbox.api.setState({
    workspace: '/repo-a',
    activeScopeKey: '/repo-a',
    hostProjectId: 'proj-other',
    sidecarConv: 'conv-retired-host',
    eventHostConvId: 'conv-retired-host',
    lastSdkConvId: 'conv-retired-host',
    scopeEpoch: 1,
    lastSnapScopeEpoch: 1,
    lastSnap: {
      scopeKey: '/repo-a',
      projectId: 'proj-a',
      coordinator: { conversationId: 'conv-coord-active-a', projectId: 'proj-a' },
      threads: [],
    },
  });

  // (a) handleDecisionAction & handleDecisionCustomSubmit strip retired hostConvId
  postCalls.length = 0;
  await sandbox.api.handleDecisionActionTrigger(
    { id: 'dec-1', threadId: 'thr-1', title: 'Merge?' },
    { id: 'opt-1', action: 'send_coordinator', label: 'Yes', message: 'Merge now' },
    null,
  );
  assert.equal(postCalls[0].postPath, '/api/decision_action');
  assert.equal(postCalls[0].payload.conversationId, '');
  assert.equal(postCalls[0].payload.coordinatorId, 'conv-coord-active-a');

  await sandbox.api.handleDecisionCustomSubmit(
    { id: 'dec-2', threadId: 'thr-1', title: 'Reply?' },
    { value: 'Custom answer', focus: () => {} },
    null,
  );
  assert.equal(postCalls[1].postPath, '/api/decision_action');
  assert.equal(postCalls[1].payload.conversationId, '');

  // (b) #btn-submit-dispatch strips retired hostConvId AND explicitly carries active coordinatorId when boardSnapValid
  postCalls.length = 0;
  getEl('f-title').value = 'Fix bug';
  getEl('f-prompt').value = 'Please fix';
  await getEl('btn-submit-dispatch').click();
  assert.equal(postCalls[0].postPath, '/api/dispatch');
  assert.equal(postCalls[0].payload.conversationId, '');
  assert.equal(postCalls[0].payload.coordinatorId, 'conv-coord-active-a');

  // When lastSnapScopeEpoch is stale (boardSnapValid=false), dispatch omits stale coordinatorId while still stripping hostConvId via hasWs
  postCalls.length = 0;
  sandbox.api.setState({ lastSnapScopeEpoch: -1 });
  getEl('f-title').value = 'Fix bug 2';
  getEl('f-prompt').value = 'Please fix 2';
  await getEl('btn-submit-dispatch').click();
  assert.equal(postCalls[0].payload.conversationId, '');
  assert.equal('coordinatorId' in postCalls[0].payload, false);
  sandbox.api.setState({ lastSnapScopeEpoch: 1 });

  // (c) #btn-save-mem, requestArchiveThread, and loadSlashCatalog (/api/commands) strip retired hostConvId
  postCalls.length = 0;
  fetchCalls.length = 0;
  await getEl('btn-save-mem').click();
  assert.equal(postCalls[0].postPath, '/api/memory_save');
  assert.equal(postCalls[0].payload.conversationId, '');

  await sandbox.api.requestArchiveThread({ threadId: 'thr-1', worktreePath: '' });
  assert.equal(postCalls[1].postPath, '/api/archive');
  assert.equal(postCalls[1].payload.conversationId, '');

  await sandbox.api.loadSlashCatalog(true);
  const cmdQs = new URLSearchParams(fetchCalls.at(-1).split('?')[1]);
  assert.equal(cmdQs.get('conversationId'), '');

  // (d) #btn-bind (/api/init) must remain UNTOUCHED and still forward hostConvId
  postCalls.length = 0;
  await getEl('btn-bind').click();
  assert.equal(postCalls[0].postPath, '/api/init');
  assert.equal(postCalls[0].payload.conversationId, 'conv-retired-host');

  // 3. Static assertions verifying all remaining endpoints in thr-215 closure checklist
  for (const snippet of [
    /buildScopePayload\(\s*\{\s*refresh:\s*forceRefresh\s*\?\s*'1'\s*:\s*'0',?\s*\},\s*\{\s*stripUnmatchedHostConv:\s*true\s*\},?\s*\)[\s\S]{0,220}useHub\s*\?\s*['"]\/api\/external_sessions['"]\s*:\s*['"]\/api\/external_codex_sessions['"]/,
    /buildScopePayload\(\s*useHub\s*\?\s*\{\s*engine:\s*eng,\s*sessionId:\s*sid\s*\}\s*:\s*\{\s*sessionId:\s*sid\s*\},\s*\{\s*stripUnmatchedHostConv:\s*true\s*\},?\s*\)[\s\S]{0,220}useHub\s*\?\s*`\/api\/external_session_detail\?\$\{qs\}`\s*:\s*`\/api\/external_codex_session_detail\?\$\{qs\}`/,
    /const sendPayload = buildScopePayload\(\{\s*threadId:\s*targetThreadId,[\s\S]{0,80}stripUnmatchedHostConv:\s*true/,
    /const payload = buildScopePayload\(\{\s*threadId:\s*targetThreadId,\s*killBackgroundTasks:\s*true,\s*\},\s*\{\s*stripUnmatchedHostConv:\s*true\s*\}\);[\s\S]{0,80}\/api\/thread_cancel/,
    /data-action="sync-th"[\s\S]{0,360}postApi\(\s*['"]\/api\/thread_sync_coord['"][\s\S]{0,140}stripUnmatchedHostConv:\s*true/,
    /btn-sync-coord[\s\S]{0,320}postApi\(\s*['"]\/api\/thread_sync_coord['"][\s\S]{0,140}stripUnmatchedHostConv:\s*true/,
    /mode:\s*['"]delete['"][\s\S]{0,60}stripUnmatchedHostConv:\s*true/,
    /action:\s*['"]archive_legacy['"][\s\S]{0,40}stripUnmatchedHostConv:\s*true/,
    /postApi\(\s*['"]\/api\/codex_install['"]\s*,\s*['"]['"]\s*,\s*buildScopePayload\(\{\},\s*\{\s*stripUnmatchedHostConv:\s*true\s*\}\)/,
    /ctx\.mode === ['"]archive['"][\s\S]{0,420}deleteBranch:\s*true,\s*\},\s*\{\s*stripUnmatchedHostConv:\s*true\s*\}/,
    /\/api\/cleanup_worktree[\s\S]{0,220}deleteBranch,[\s\S]{0,40}stripUnmatchedHostConv:\s*true/,
  ]) {
    assert.match(appJs, snippet);
  }
  const refreshBoardSrc = extractFunctionSource(appJs, 'refreshBoard');
  assert.match(refreshBoardSrc, /buildScopePayload\(/);
  assert.match(refreshBoardSrc, /\/api\/state\?/);
  assert.doesNotMatch(refreshBoardSrc, /stripUnmatchedHostConv/);
});
