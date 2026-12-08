import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  allocateAndCreateTaskWithLinksInDb,
  allocateAndInsertThreadInDb,
  claimCompletionSyncLocksInDb,
  claimWatchdogDeliveryInDb,
  closeStoreDb,
  countArchivedThreadsByScope,
  DB_FILENAME,
  deleteExternalCodexArchivesInDb,
  hasScopeThreadMatchingCallerInDb,
  openRawDatabase,
  openStoreDb,
  queryActiveThreadsByScope,
  queryArchivedDigestRowsByScope,
  queryArchivedTasksCountByScope,
  queryArchivedThreadsPage,
  queryCompletionSyncLocksByThread,
  queryCoordinatorByScope,
  queryDecisionsByScope,
  queryDismissedAutoDecisionsByScope,
  queryExternalArchivesByScope,
  queryTaskByRefInScope,
  queryTasksByScope,
  queryThreadById,
  queryWatchdogStateByScope,
  queryWatchdogThread,
  resetDbPerfStats,
  rollbackWatchdogDeliveryInDb,
  runInWriteTransaction,
  updateThreadFieldsOptimistic,
  upsertCoordinator,
  upsertDecisionInDb,
  upsertDismissedAutoDecisionInDb,
  upsertExternalCodexArchivesInDb,
  upsertTaskInDb,
  upsertWatchdogScopeInDb,
  upsertWatchdogThreadInDb,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import {
  archiveExternalCodexSessionsInStore,
  unarchiveExternalCodexSessionsInStore,
} from '../lib/engines/codex-external-archives.mjs';
import { resetLsEndpointCache, resetModelConfigCache, WORKER_UPDATE_STEPS_AGENT_SPEC } from '../lib/ls-client.mjs';
import {
  archiveThread,
  assertNotRetiredCoordinator,
  buildCachedStateSnapshot,
  cancelThread,
  dispatchThread,
  getStorePerfCounters,
  getThreadDetail,
  loadRegistry,
  manageTasks,
  markThreadRead,
  mutateRegistry,
  normalizeKey,
  resetStorePerfCaches,
  saveRegistry,
  saveSettingsWithFastResponse,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import {
  consumePendingWatchdogAlertsForPreInvocation,
  patrolProjectScope,
  snoozeWatchdogThread,
} from '../lib/watchdog.mjs';

const WORKTREE_ROOT = resolve(import.meta.dirname, '..');

function makeHotpathEnv(prefix = 'pt-sqlite-hotpaths-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  const repoA = join(root, 'repo-alpha');
  const repoB = join(root, 'repo-beta');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(join(repoA, '.agents', 'rules'), { recursive: true });
  mkdirSync(join(repoB, '.agents', 'rules'), { recursive: true });
  return { root, geminiDir, appDataDir, stateDir, brainDir, repoA, repoB };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    resetModelConfigCache();
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function writeTranscript(brainDir, conversationId, entries) {
  const dir = join(brainDir, conversationId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'transcript.jsonl'),
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8',
  );
}

function writeMockAgentApiExe(dir, logPath, name = 'mock-agentapi') {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(
    scriptPath,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));\n`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(dir, `${name}.sh`);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  return shPath;
}

function seedProductionScaleDb(env) {
  const keyA = normalizeKey(env.repoA);
  const keyB = normalizeKey(env.repoB);
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const promptPad = 'P'.repeat(7600);
  const threads = {};
  const tsk001Ids = [];
  const tsk002Ids = [];
  const tsk003Ids = [];

  for (let i = 1; i <= 340; i += 1) {
    const seq = i;
    const id = `thr-${String(seq).padStart(3, '0')}`;
    const isActive = seq <= 8;
    const archived = !isActive;
    const convId = `conv-scale-${String(seq).padStart(3, '0')}`;
    const tsIso = new Date(baseMs + seq * 1000).toISOString();
    const taskId =
      seq <= 2 ? 'tsk-alpha-001' : seq === 3 ? 'tsk-alpha-002' : seq >= 9 && seq <= 11 ? 'tsk-alpha-003' : '';
    if (taskId === 'tsk-alpha-001') tsk001Ids.push(id);
    if (taskId === 'tsk-alpha-002') tsk002Ids.push(id);
    if (taskId === 'tsk-alpha-003') tsk003Ids.push(id);

    threads[id] = {
      threadId: id,
      projectSeq: seq,
      localId: id,
      conversationId: convId,
      coordinatorId: 'conv-coord-alpha',
      workspaceKey: keyA,
      workspacePath: env.repoA,
      repoRoot: env.repoA,
      projectId: 'proj-alpha',
      title: `${isActive ? 'Active' : 'Archived'} thread ${id}`,
      model: 'pro',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived,
      archivedAt: archived ? tsIso : '',
      worktreePath: archived && seq % 25 === 0 ? join(env.root, `missing-wt-${id}`) : '',
      taskPrompt: `Task prompt for ${id}: ${promptPad}`,
      lastSummary: `Summary for ${id}`,
      taskId,
      createdAt: tsIso,
      updatedAt: tsIso,
      lastStepCount: isActive ? 5 : 20,
      modelSwitchBaselineGenCount: seq === 4 ? -1 : 0,
      ...(seq === 4
        ? { pendingModelSwitch: { targetModel: 'model-next', requestedAt: tsIso } }
        : {}),
    };
  }

  // Sibling isolated scope repoB
  threads['thr-beta-001'] = {
    threadId: 'thr-beta-001',
    projectSeq: 1,
    localId: 'thr-001',
    conversationId: 'conv-beta-001',
    coordinatorId: 'conv-coord-beta',
    workspaceKey: keyB,
    workspacePath: env.repoB,
    repoRoot: env.repoB,
    projectId: 'proj-beta',
    title: 'Beta isolated thread',
    model: 'flash',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    taskPrompt: 'Beta prompt',
    createdAt: new Date(baseMs).toISOString(),
    updatedAt: new Date(baseMs).toISOString(),
  };

  const t1Iso = new Date(baseMs + 5000).toISOString();
  const tasks = {
    'tsk-alpha-001': {
      taskKey: 'tsk-alpha-001',
      id: 'tsk-001',
      localId: 'tsk-001',
      projectSeq: 1,
      workspaceKey: keyA,
      projectId: 'proj-alpha',
      coordinatorId: 'conv-coord-alpha',
      title: 'Hotpath Active Task',
      status: 'active',
      threadIds: tsk001Ids,
      threadLinks: Object.fromEntries(tsk001Ids.map((tid) => [tid, { state: 'linked', updatedAt: t1Iso }])),
      createdAt: t1Iso,
      updatedAt: t1Iso,
      statusUpdatedAt: t1Iso,
    },
    'tsk-alpha-002': {
      taskKey: 'tsk-alpha-002',
      id: 'tsk-002',
      localId: 'tsk-002',
      projectSeq: 2,
      workspaceKey: keyA,
      projectId: 'proj-alpha',
      coordinatorId: 'conv-coord-alpha',
      title: 'Blocked Task',
      status: 'blocked',
      threadIds: tsk002Ids,
      threadLinks: Object.fromEntries(tsk002Ids.map((tid) => [tid, { state: 'linked', updatedAt: t1Iso }])),
      createdAt: t1Iso,
      updatedAt: t1Iso,
      statusUpdatedAt: t1Iso,
    },
    'tsk-alpha-003': {
      taskKey: 'tsk-alpha-003',
      id: 'tsk-003',
      localId: 'tsk-003',
      projectSeq: 3,
      workspaceKey: keyA,
      projectId: 'proj-alpha',
      coordinatorId: 'conv-coord-alpha',
      title: 'Completed Task With Archived Threads',
      status: 'completed',
      threadIds: tsk003Ids,
      threadLinks: Object.fromEntries(tsk003Ids.map((tid) => [tid, { state: 'linked', updatedAt: t1Iso }])),
      createdAt: t1Iso,
      updatedAt: t1Iso,
      statusUpdatedAt: t1Iso,
      completedAt: t1Iso,
    },
    'tsk-alpha-004': {
      taskKey: 'tsk-alpha-004',
      id: 'tsk-004',
      localId: 'tsk-004',
      projectSeq: 4,
      workspaceKey: keyA,
      projectId: 'proj-alpha',
      coordinatorId: 'conv-coord-alpha',
      title: 'Archived Task Container',
      status: 'archived',
      threadIds: [],
      threadLinks: {},
      createdAt: t1Iso,
      updatedAt: t1Iso,
      statusUpdatedAt: t1Iso,
      archivedAt: t1Iso,
    },
  };

  const reg = {
    version: 1,
    seq: 341,
    decisionSeq: 1,
    projectSeqs: { [keyA]: 340, [keyB]: 1 },
    taskSeqs: { [keyA]: 4, [keyB]: 0 },
    coordinators: {
      [keyA]: {
        key: keyA,
        conversationId: 'conv-coord-alpha',
        projectId: 'proj-alpha',
        workspacePath: env.repoA,
        repoRoot: env.repoA,
        title: '[Coordinator] Alpha',
        directiveVersion: 25,
        lastStepCount: 10,
        retiredCoordinatorIds: ['conv-retired-old'],
        reboundBaselineStepIndex: 42,
        reboundBaselineAt: t1Iso,
        createdAt: t1Iso,
        updatedAt: t1Iso,
      },
      [keyB]: {
        key: keyB,
        conversationId: 'conv-coord-beta',
        projectId: 'proj-beta',
        workspacePath: env.repoB,
        repoRoot: env.repoB,
        title: '[Coordinator] Beta',
        directiveVersion: 25,
        lastStepCount: 1,
        createdAt: t1Iso,
        updatedAt: t1Iso,
      },
    },
    threads,
    tasks,
    decisions: {
      'dec-001': {
        id: 'dec-001',
        source: 'explicit',
        workspaceKey: keyA,
        projectId: 'proj-alpha',
        coordinatorId: 'conv-coord-alpha',
        threadId: 'thr-001',
        title: 'Pending production decision',
        summary: 'Test explicit decision',
        options: [{ id: 'opt-1', label: 'Proceed', action: 'dismiss', style: 'primary' }],
        status: 'pending',
        createdAt: t1Iso,
        updatedAt: t1Iso,
      },
    },
    dismissedAutoDecisions: {},
    inFlightAutoDecisions: {},
    watchdogState: {},
  };

  const db = openStoreDb(env.stateDir);
  writeRegistrySnapshotToDb(db, reg, { nowIso: t1Iso });
  return { keyA, keyB, totalPromptBytes: Object.values(threads).reduce((acc, th) => acc + (th.taskPrompt?.length || 0), 0) };
}

test('SQLite Stage 2 production-scale hot-read benchmark (332 archived + 8 active threads, ~2.5MB task_prompt): sub-5ms board queries, paginated archived reads, detail hydration, and zero full-snapshot reads', async (t) => {
  const env = makeHotpathEnv('pt-hp-read-');
  try {
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        const seeded = seedProductionScaleDb(env);
        assert.ok(
          seeded.totalPromptBytes >= 2_500_000,
          `Expected >= 2.5MB total taskPrompt, got ${seeded.totalPromptBytes}`,
        );
        const db = openStoreDb();
        assert.equal(countArchivedThreadsByScope(db, seeded.keyA), 332);

        // Warmup + reset counters
        queryActiveThreadsByScope(db, seeded.keyA, { includeTaskPrompt: false });
        buildCachedStateSnapshot({
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          compact: true,
        });
        resetStorePerfCaches();

        const dbReopened = openStoreDb();
        const timings = [];
        let lastActiveRows = [];
        for (let i = 0; i < 20; i += 1) {
          const t0 = performance.now();
          lastActiveRows = queryActiveThreadsByScope(dbReopened, seeded.keyA, { includeTaskPrompt: false });
          timings.push(performance.now() - t0);
        }
        const avgActiveQueryMs = timings.reduce((a, b) => a + b, 0) / timings.length;
        const maxActiveQueryMs = Math.max(...timings);
        t.diagnostic(
          `queryActiveThreadsByScope(332 archived / 8 active, ~2.58MB task_prompt): avg=${avgActiveQueryMs.toFixed(3)}ms, max=${maxActiveQueryMs.toFixed(3)}ms`,
        );

        assert.equal(lastActiveRows.length, 8);
        assert.ok(lastActiveRows.every((r) => !r.archived && !('taskPrompt' in r) && r.taskSnippet.length > 0));
        assert.ok(avgActiveQueryMs < 5, `Expected avg queryActiveThreadsByScope < 5ms, got ${avgActiveQueryMs.toFixed(3)}ms`);

        resetStorePerfCaches();
        const tSnap0 = performance.now();
        const snap = buildCachedStateSnapshot({
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          compact: true,
        });
        const snapMs = performance.now() - tSnap0;
        const snapPerf = getStorePerfCounters();
        t.diagnostic(
          `buildCachedStateSnapshot(compact: true): ${snapMs.toFixed(3)}ms (dbQueries=${snapPerf.dbQueries}, fullReads=${snapPerf.dbFullSnapshotReads}, fullWrites=${snapPerf.dbFullSnapshotWrites})`,
        );
        assert.ok(snapMs < 80, `Expected cold buildCachedStateSnapshot < 80ms on 340 threads under concurrent IO, got ${snapMs.toFixed(3)}ms`);
        assert.equal(snap.threads.length, 8);
        assert.equal(snap.archivedCount, 332);
        assert.ok(snap.threads.every((th) => !('taskPrompt' in th)));
        assert.equal(snap.tasks.length, 3);
        assert.equal(snap.archivedTasksCount, 1);
        assert.equal(snapPerf.dbFullSnapshotReads, 0);
        assert.equal(snapPerf.dbFullSnapshotWrites, 0);

        // Second warm call & 10-iteration warm average (< 15ms full board+FS snapshot, 0 full-snapshot SQL ops)
        resetDbPerfStats();
        const warmSnapTimes = [];
        let snapWarm = null;
        for (let i = 0; i < 10; i += 1) {
          const tw0 = performance.now();
          snapWarm = buildCachedStateSnapshot({
            workspacePath: env.repoA,
            coordinatorId: 'conv-coord-alpha',
            compact: true,
          });
          warmSnapTimes.push(performance.now() - tw0);
        }
        const warmAvgMs = warmSnapTimes.reduce((a, b) => a + b, 0) / warmSnapTimes.length;
        const warmPerf = getStorePerfCounters();
        t.diagnostic(
          `buildCachedStateSnapshot(warm avg over 10): ${warmAvgMs.toFixed(3)}ms (dbQueries/call=${(warmPerf.dbQueries / 10).toFixed(1)}, fullReads=${warmPerf.dbFullSnapshotReads})`,
        );
        assert.ok(
          warmAvgMs < 15,
          `Expected warm avg buildCachedStateSnapshot < 15ms, got ${warmAvgMs.toFixed(3)}ms`,
        );
        assert.equal(snapWarm.archivedDigest, snap.archivedDigest);
        assert.equal(snapWarm.tasksDigest, snap.tasksDigest);
        assert.equal(warmPerf.dbFullSnapshotReads, 0);
        assert.equal(warmPerf.dbFullSnapshotWrites, 0);

        // syncThreads(compact: true) skips archived rows & zero full snapshots
        resetStorePerfCaches();
        const tSync0 = performance.now();
        const syncState = await syncThreads({
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          compact: true,
        });
        const syncMs = performance.now() - tSync0;
        const syncPerf = getStorePerfCounters();
        t.diagnostic(`syncThreads(compact: true): ${syncMs.toFixed(3)}ms (fullReads=${syncPerf.dbFullSnapshotReads}, fullWrites=${syncPerf.dbFullSnapshotWrites})`);
        assert.equal(syncState.threads.length, 8);
        assert.equal(syncState.archivedCount, 332);
        assert.ok(syncState.threads.every((th) => !('taskPrompt' in th)));
        assert.equal(syncPerf.dbFullSnapshotReads, 0);
        assert.equal(syncPerf.dbFullSnapshotWrites, 0);

        // Paginated archived query omits taskPrompt
        const page0 = queryArchivedThreadsPage(openStoreDb(), seeded.keyA, {
          limit: 20,
          offset: 0,
          includeTaskPrompt: false,
        });
        const page1 = queryArchivedThreadsPage(openStoreDb(), seeded.keyA, {
          limit: 20,
          offset: 20,
          includeTaskPrompt: false,
        });
        assert.equal(page0.length, 20);
        assert.equal(page1.length, 20);
        assert.ok(page0.every((r) => r.archived && !('taskPrompt' in r)));
        assert.equal(
          page0.some((a) => page1.some((b) => b.threadId === a.threadId)),
          false,
        );

        // getThreadDetail hydrates taskPrompt ONLY for target thr-001 with 0 full-snapshot reads
        resetStorePerfCaches();
        const detail = await getThreadDetail({ threadId: 'thr-001', workspacePath: env.repoA });
        const detailPerf = getStorePerfCounters();
        assert.equal(detail.threadId, 'thr-001');
        assert.ok(detail.taskPrompt.length >= 7500);
        assert.equal(detailPerf.dbFullSnapshotReads, 0);
        assert.equal(detailPerf.dbFullSnapshotWrites, 0);
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('SQLite Stage 2 Watchdog CAS, Hook PreToolUse/PreInvocation, & sync_claim concurrency (<5ms, single winner, zero .claim files)', async (t) => {
  const env = makeHotpathEnv('pt-hp-cas-');
  try {
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        const seeded = seedProductionScaleDb(env);
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const db = openStoreDb();

        // 1. Watchdog SQL CAS atomic claim race
        upsertWatchdogScopeInDb(db, seeded.keyA, {
          scopeKey: seeded.keyA,
          coordinatorId: 'conv-coord-alpha',
          updatedAt: nowIso,
        });
        upsertWatchdogThreadInDb(db, seeded.keyA, 'thr-001', {
          state: 'stalled',
          stalled: true,
          stallReason: 'no_progress_running',
          stallFingerprint: 'no_progress_running|s:5|b:100|rs:RUN_STATE_RUNNING|bg:0',
          stalledSinceAt: new Date(nowMs - 60_000).toISOString(),
          stalledDurationMs: 60_000,
          lastProgressAt: new Date(nowMs - 600_000).toISOString(),
          pendingDelivery: true,
          pendingDeliveryReason: 'coordinator_running',
          pendingDeliveryPayload: {
            threadId: 'thr-001',
            localId: 'thr-001',
            title: 'Active thread thr-001',
            conversationId: 'conv-scale-001',
            coordinatorId: 'conv-coord-alpha',
            workspacePath: env.repoA,
            stallReason: 'no_progress_running',
            stallFingerprint: 'no_progress_running|s:5|b:100|rs:RUN_STATE_RUNNING|bg:0',
            stalledDurationMs: 60_000,
            lastProgressAt: new Date(nowMs - 600_000).toISOString(),
            runState: 'RUN_STATE_RUNNING',
            alertNumber: 1,
          },
          updatedAt: nowIso,
        });

        resetStorePerfCaches();
        const dbCas = openStoreDb();
        const tCas0 = performance.now();
        const claim1 = claimWatchdogDeliveryInDb(dbCas, {
          scopeKey: seeded.keyA,
          coordinatorId: 'conv-coord-alpha',
          claimToken: 'tok-patrol-1',
          owner: 'patrol',
          nowMs,
        });
        const claim2 = claimWatchdogDeliveryInDb(dbCas, {
          scopeKey: seeded.keyA,
          coordinatorId: 'conv-coord-alpha',
          claimToken: 'tok-patrol-2',
          owner: 'patrol',
          nowMs,
        });
        const casMs = performance.now() - tCas0;
        const casPerf = getStorePerfCounters();
        t.diagnostic(`claimWatchdogDeliveryInDb race: ${casMs.toFixed(3)}ms`);
        assert.ok(casMs < 5, `Expected Watchdog CAS < 5ms, got ${casMs.toFixed(3)}ms`);
        assert.equal(claim1.length, 1);
        assert.equal(claim2.length, 0, 'competing claim must lose atomically');
        assert.equal(casPerf.dbFullSnapshotReads, 0);
        assert.equal(casPerf.dbFullSnapshotWrites, 0);

        // Active claim protects against PreInvocation double-delivery (< 5ms index pre-check, zero write tx)
        resetDbPerfStats();
        const tPreFast0 = performance.now();
        const suppressedAlert = consumePendingWatchdogAlertsForPreInvocation({
          key: seeded.keyA,
          conversationId: 'conv-coord-alpha',
        });
        const preFastMs = performance.now() - tPreFast0;
        const preFastPerf = getStorePerfCounters();
        t.diagnostic(`consumePendingWatchdogAlertsForPreInvocation(no-op fast path): ${preFastMs.toFixed(3)}ms (dbQueries=${preFastPerf.dbQueries}, writeTxns=${preFastPerf.dbWriteTxns})`);
        assert.equal(suppressedAlert, '');
        assert.ok(preFastMs < 5, `Expected no-op PreInvocation watchdog check < 5ms, got ${preFastMs.toFixed(3)}ms`);
        assert.equal(preFastPerf.dbWriteTxns, 0);

        // Rollback lets PreInvocation deliver once in <15ms (atomic SQLite write tx commit)
        rollbackWatchdogDeliveryInDb(dbCas, seeded.keyA, [{ threadId: 'thr-001' }], {
          claimToken: 'tok-patrol-1',
        });
        resetDbPerfStats();
        const tPre0 = performance.now();
        const deliveredAlert = consumePendingWatchdogAlertsForPreInvocation({
          key: seeded.keyA,
          conversationId: 'conv-coord-alpha',
        });
        const preMs = performance.now() - tPre0;
        const prePerf = getStorePerfCounters();
        t.diagnostic(`consumePendingWatchdogAlertsForPreInvocation(deliver tx): ${preMs.toFixed(3)}ms (dbQueries=${prePerf.dbQueries}, writeTxns=${prePerf.dbWriteTxns})`);
        assert.ok(preMs < 15, `Expected PreInvocation watchdog deliver tx < 15ms, got ${preMs.toFixed(3)}ms`);
        assert.match(deliveredAlert, /thr-001/);
        assert.equal(prePerf.dbFullSnapshotReads, 0);
        assert.equal(prePerf.dbFullSnapshotWrites, 0);

        // Patrol cycle on 340-thread DB avoids full snapshot reads/writes
        resetStorePerfCaches();
        await patrolProjectScope(seeded.keyA, {
          deps: { loadSettings: () => ({}), getConversation: async () => null },
        });
        const patrolPerf = getStorePerfCounters();
        assert.equal(patrolPerf.dbFullSnapshotReads, 0);
        assert.equal(patrolPerf.dbFullSnapshotWrites, 0);

        // 2. sync_claim SQLite concurrency & zero .claim files
        const sendLog = join(env.root, 'agentapi-hotpath.jsonl');
        process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApiExe(env.root, sendLog, 'ok-hp');
        writeTranscript(env.brainDir, 'conv-scale-002', [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'start' },
          {
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Finished\n\n### Thread Summary\n- Stage 2 verified cleanly.',
          },
        ]);

        const lockRace1 = claimCompletionSyncLocksInDb(openStoreDb(), {
          keys: ['thr-001:step:5'],
          threadId: 'thr-001',
          stepIndex: 5,
          ownerPid: process.pid,
          claimToken: 'tok-race-a',
          nowMs: Date.now(),
          ttlMs: 30_000,
        });
        const lockRace2 = claimCompletionSyncLocksInDb(openStoreDb(), {
          keys: ['thr-001:step:5'],
          threadId: 'thr-001',
          stepIndex: 5,
          ownerPid: process.pid,
          claimToken: 'tok-race-b',
          nowMs: Date.now(),
          ttlMs: 30_000,
        });
        assert.equal(lockRace1.claimed, true);
        assert.equal(lockRace2.claimed, false);
        assert.equal(lockRace2.reason, 'already_claimed');

        resetStorePerfCaches();
        const [syncA, syncB] = await Promise.all([
          syncCompletionToCoordinator({ threadId: 'thr-002', force: false, timeoutMs: 5000 }),
          syncCompletionToCoordinator({ threadId: 'thr-002', force: false, timeoutMs: 5000 }),
        ]);
        const syncRacePerf = getStorePerfCounters();
        assert.equal([syncA.synced, syncB.synced].filter(Boolean).length, 1);
        const sentCount = readFileSync(sendLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
        assert.equal(sentCount, 1, 'concurrent syncCompletionToCoordinator must deliver once');
        assert.equal(existsSync(join(env.stateDir, 'sync-claims')), false);
        assert.equal(syncRacePerf.claimsReaddirCount, 0);
        assert.equal(syncRacePerf.dbFullSnapshotReads, 0);
        assert.equal(syncRacePerf.dbFullSnapshotWrites, 0);
        assert.ok(
          queryCompletionSyncLocksByThread(openStoreDb(), 'thr-002').some((r) => r.state === 'synced'),
        );

        // 3. Hook PreToolUse (allow + deny) & PreInvocation child runs against 340-thread WAL DB without loadRegistry
        const hookPath = join(WORKTREE_ROOT, 'scripts', 'hook-handler.mjs');
        const hookAllowChild = spawnSync(process.execPath, [hookPath], {
          cwd: WORKTREE_ROOT,
          env: buildTestChildEnv({
            ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
            ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
          }),
          input: JSON.stringify({
            hookEventName: 'PreToolUse',
            conversationId: 'conv-coord-alpha',
            toolCall: { name: 'run_command', args: {} },
          }),
          encoding: 'utf8',
        });
        assert.equal(hookAllowChild.status, 0, hookAllowChild.stderr);
        assert.equal(JSON.parse(hookAllowChild.stdout.trim()).decision, 'allow');

        const hookDenyChild = spawnSync(process.execPath, [hookPath], {
          cwd: WORKTREE_ROOT,
          env: buildTestChildEnv({
            ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
            ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
          }),
          input: JSON.stringify({
            hookEventName: 'PreToolUse',
            conversationId: 'conv-coord-alpha',
            toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } },
          }),
          encoding: 'utf8',
        });
        assert.equal(hookDenyChild.status, 0, hookDenyChild.stderr);
        assert.equal(JSON.parse(hookDenyChild.stdout.trim()).decision, 'deny');

        // PreInvocation surfaces unnotified completion from thr-003 & updates coordinator lastStepCount (340-thread WAL DB)
        writeTranscript(env.brainDir, 'conv-scale-003', [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'run task' },
          {
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Complete\n\n### Thread Summary\n- Hook SQLite PreInvocation works.',
          },
        ]);
        updateThreadFieldsOptimistic(openStoreDb(), 'thr-003', (cur) => ({
          ...cur,
          runState: 'RUN_STATE_IDLE',
          bucket: 'idle',
          notifiedCoordinatorAt: '',
          lastCompletedAt: new Date(Date.now() - 1000).toISOString(),
          updatedAt: new Date(Date.now() - 1000).toISOString(),
        }));
        const preHookChild = spawnSync(process.execPath, [hookPath], {
          cwd: WORKTREE_ROOT,
          env: buildTestChildEnv({
            ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
            ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
          }),
          input: JSON.stringify({
            hookEventName: 'PreInvocation',
            conversationId: 'conv-coord-alpha',
            initialNumSteps: 11,
            prompt: 'continue',
          }),
          encoding: 'utf8',
        });
        assert.equal(preHookChild.status, 0, preHookChild.stderr);
        const preHookOut = JSON.parse(preHookChild.stdout.trim());
        assert.ok(Array.isArray(preHookOut.injectSteps) && preHookOut.injectSteps.length >= 1);
        assert.match(preHookOut.injectSteps[0].systemMessage.systemMessage, /thr-003/);
        const updatedCoord = queryCoordinatorByScope(openStoreDb(), seeded.keyA);
        assert.equal(updatedCoord.lastStepCount, 11);
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('SQLite Stage 2 invariants: #5 Rebind/retired, #20 Cancel/Kill watermarks, #39 Task SQL CRUD, #40 Negative modelSwitchBaselineGenCount, & incremental Codex archives', async () => {
  const env = makeHotpathEnv('pt-hp-inv-');
  try {
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        const seeded = seedProductionScaleDb(env);
        const db = openStoreDb();

        // #5 Rebind baseline + retired guard
        assert.throws(
          () =>
            assertNotRetiredCoordinator(
              { __isDbScopeContext: true, __db: db, coordinators: {} },
              { coordinatorId: 'conv-retired-old' },
            ),
          /retired/i,
        );
        const coord = queryCoordinatorByScope(db, seeded.keyA);
        assert.equal(coord.reboundBaselineStepIndex, 42);
        upsertCoordinator(db, coord.key, { ...coord, lastStepCount: 19, updatedAt: new Date().toISOString() });
        assert.equal(queryCoordinatorByScope(db, seeded.keyA).reboundBaselineStepIndex, 42);

        // #40 Negative modelSwitchBaselineGenCount (-1 explicit sentinel) & pendingModelSwitch roundtrip
        const thr4Before = queryThreadById(db, 'thr-004');
        assert.equal(thr4Before.modelSwitchBaselineGenCount, -1);
        assert.equal(thr4Before.pendingModelSwitch?.targetModel, 'model-next');
        updateThreadFieldsOptimistic(db, 'thr-004', (cur) => ({
          ...cur,
          lastSummary: 'Updated without losing -1 sentinel',
          updatedAt: new Date().toISOString(),
        }));
        const thr4After = queryThreadById(db, 'thr-004');
        assert.equal(thr4After.modelSwitchBaselineGenCount, -1);
        assert.equal(thr4After.pendingModelSwitch?.targetModel, 'model-next');

        // #20 Cancel/Kill dual watermarks preserved monotonically across markThreadRead
        const killIso = '2026-12-01T01:00:00.000Z';
        const cancelIso = '2026-12-01T01:01:00.000Z';
        writeTranscript(env.brainDir, 'conv-scale-005', [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'start' },
          {
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Acked summary',
          },
        ]);
        updateThreadFieldsOptimistic(db, 'thr-005', (cur) => ({
          ...cur,
          bgTasksKilledAt: killIso,
          canceledAt: cancelIso,
          canceledStepIndex: 4,
          updatedAt: cancelIso,
        }));
        await markThreadRead({
          threadId: 'thr-005',
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
        });
        const thr5After = queryThreadById(openStoreDb(), 'thr-005');
        assert.equal(thr5After.bgTasksKilledAt, killIso);
        assert.equal(thr5After.canceledAt, cancelIso);
        assert.ok(thr5After.viewedAt);
        assert.equal(thr5After.acknowledgedStepIndex, 5);

        // #39 Task SQL CRUD with zero full-snapshot reads/writes
        resetStorePerfCaches();
        const createdTask = await manageTasks({
          action: 'create',
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          title: 'Stage 2 SQL Task',
          threadIds: ['thr-006', 'thr-007'],
        });
        assert.equal(createdTask.task.localId, 'tsk-005');
        await manageTasks({
          action: 'unlink_thread',
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          taskId: 'tsk-005',
          threadId: 'thr-007',
        });
        const completedTask = await manageTasks({
          action: 'complete',
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          taskId: 'tsk-005',
        });
        assert.equal(completedTask.task.status, 'completed');
        const archivedTask = await manageTasks({
          action: 'archive',
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          taskId: 'tsk-005',
        });
        assert.equal(archivedTask.task.status, 'archived');
        const taskPerf = getStorePerfCounters();
        assert.equal(taskPerf.dbFullSnapshotReads, 0);
        assert.equal(taskPerf.dbFullSnapshotWrites, 0);

        const snapAfterTasks = buildCachedStateSnapshot({
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          compact: true,
        });
        assert.equal(snapAfterTasks.archivedTasksCount, 2);
        assert.equal(queryThreadById(openStoreDb(), 'thr-006').taskId, createdTask.task.taskKey);
        assert.equal(queryThreadById(openStoreDb(), 'thr-007').taskId, '');

        // Incremental External Codex Archives (does not touch sibling rows or sibling scope)
        const origAt = '2026-12-01T00:05:00.000Z';
        upsertExternalCodexArchivesInDb(openStoreDb(), [
          {
            scopeKey: seeded.keyA,
            sessionIdLower: 'sess-keep',
            record: { sessionId: 'sess-keep', title: 'Keep', archivedAt: origAt },
          },
          {
            scopeKey: seeded.keyB,
            sessionIdLower: 'sess-beta',
            record: { sessionId: 'sess-beta', title: 'Beta Keep', archivedAt: origAt },
          },
        ]);
        resetStorePerfCaches();
        archiveExternalCodexSessionsInStore({
          scopeKey: seeded.keyA,
          entries: [
            { id: 'sess-new', title: 'New Archived', cwd: env.repoA, archivedAt: '2026-12-01T02:00:00.000Z' },
          ],
        });
        unarchiveExternalCodexSessionsInStore({
          scopeKey: seeded.keyA,
          sessionIds: ['sess-new'],
        });
        const extPerf = getStorePerfCounters();
        assert.equal(extPerf.dbFullSnapshotReads, 0);
        assert.equal(extPerf.dbFullSnapshotWrites, 0);
        const rowsA = queryExternalArchivesByScope(openStoreDb(), seeded.keyA);
        const rowsB = queryExternalArchivesByScope(openStoreDb(), seeded.keyB);
        assert.equal(rowsA.find((r) => r.session_id === 'sess-keep')?.archived_at, origAt);
        assert.equal(rowsA.find((r) => r.session_id === 'sess-new'), undefined);
        assert.equal(rowsB.find((r) => r.session_id === 'sess-beta')?.archived_at, origAt);
        deleteExternalCodexArchivesInDb(openStoreDb(), [
          { scopeKey: seeded.keyB, sessionIdLower: 'sess-beta' },
        ]);
        assert.deepEqual(queryExternalArchivesByScope(openStoreDb(), seeded.keyB), []);
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Review fixes [P1-1] & [P2-2]: snoozeWatchdogThread persists dismissed_auto_decisions and SQL fast-paths filter retired coordinators and worker sessions', async () => {
  const env = makeHotpathEnv('pt-hp-wd-review-');
  try {
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        const seeded = seedProductionScaleDb(env);
        resetDbPerfStats();
        resetStorePerfCaches();

        // [P1-1] snoozeWatchdogThread passes autoKey + entry to upsertDismissedAutoDecisionInDb
        const snoozeRes = await snoozeWatchdogThread({
          threadId: 'thr-001',
          workspaceKey: seeded.keyA,
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          minutes: 15,
          deps: { now: () => Date.parse('2026-12-01T01:00:00.000Z') },
        });
        assert.equal(snoozeRes.ok, true);
        assert.equal(snoozeRes.threadId, 'thr-001');
        assert.equal(snoozeRes.minutes, 15);

        const dismissed = queryDismissedAutoDecisionsByScope(openStoreDb(), seeded.keyA);
        const expectedAutoKey = 'thr-001:watchdog_stalled';
        assert.ok(dismissed[expectedAutoKey], 'snoozeWatchdogThread must persist row into dismissed_auto_decisions');
        assert.equal(dismissed[expectedAutoKey].key, expectedAutoKey);
        assert.equal(dismissed[expectedAutoKey].threadId, 'thr-001');
        assert.equal(dismissed[expectedAutoKey].autoKind, 'watchdog_stalled');
        assert.equal(dismissed[expectedAutoKey].resolution, 'snooze');

        // [P2-2] Watchdog SQL fast-paths reject retired coordinators & worker sessions before LS RPC
        const lsCalls = [];
        const wdDeps = {
          getCoordinatorTrajectory: () => {
            lsCalls.push('getCoordinatorTrajectory');
            return null;
          },
          getAllTrajectories: () => {
            lsCalls.push('getAllTrajectories');
            return {};
          },
          sendToCoordinator: () => {
            lsCalls.push('sendToCoordinator');
            return { ok: true };
          },
          loadSettings: () => ({ watchdog: { enabled: true } }),
        };

        const origCoord = queryCoordinatorByScope(openStoreDb(), seeded.keyA);
        assert.ok(origCoord);

        // Pre-seed a pendingDelivery alert to verify retired / worker guards do NOT consume it
        const wdNowIso = '2026-12-01T01:02:00.000Z';
        upsertWatchdogScopeInDb(openStoreDb(), seeded.keyA, {
          scopeKey: seeded.keyA,
          coordinatorId: 'conv-coord-alpha',
          updatedAt: wdNowIso,
        });
        upsertWatchdogThreadInDb(openStoreDb(), seeded.keyA, 'thr-001', {
          state: 'stalled',
          stalled: true,
          stallReason: 'no_progress_running',
          stallFingerprint: 'no_progress_running|s:5|b:100|rs:RUN_STATE_RUNNING|bg:0',
          stalledSinceAt: '2026-12-01T01:01:00.000Z',
          stalledDurationMs: 60_000,
          lastProgressAt: '2026-12-01T00:50:00.000Z',
          pendingDelivery: true,
          pendingDeliveryReason: 'coordinator_running',
          pendingDeliveryPayload: {
            threadId: 'thr-001',
            localId: 'thr-001',
            title: 'Active thread thr-001',
            conversationId: 'conv-scale-001',
            coordinatorId: 'conv-coord-alpha',
            workspacePath: env.repoA,
            stallReason: 'no_progress_running',
            stallFingerprint: 'no_progress_running|s:5|b:100|rs:RUN_STATE_RUNNING|bg:0',
            stalledDurationMs: 60_000,
            lastProgressAt: '2026-12-01T00:50:00.000Z',
            runState: 'RUN_STATE_RUNNING',
            alertNumber: 1,
          },
          updatedAt: wdNowIso,
        });

        // Case A: Coordinator listed in retiredCoordinatorIds on coordinator record
        upsertCoordinator(openStoreDb(), seeded.keyA, {
          ...origCoord,
          conversationId: 'conv-retired-old',
          retiredCoordinatorIds: ['conv-retired-old'],
        });
        const patrolRetired = await patrolProjectScope(seeded.keyA, { manual: true, deps: wdDeps });
        assert.equal(patrolRetired.ok, true);
        assert.equal(patrolRetired.skipped, true);
        assert.equal(patrolRetired.reason, 'no_coordinator');
        assert.equal(lsCalls.length, 0);

        // Pre-invocation SQL fast-path (resolveLiveCoordSqlOrLegacy) also skips retired coordinator cleanly without consuming pendingDelivery
        const preRetired = await consumePendingWatchdogAlertsForPreInvocation({
          key: seeded.keyA,
          workspacePath: env.repoA,
          conversationId: 'conv-retired-old',
        });
        assert.equal(preRetired, '');
        assert.equal(queryWatchdogThread(openStoreDb(), seeded.keyA, 'thr-001')?.pendingDelivery, true);

        // Case B: Coordinator conversationId belongs to a worker thread
        upsertCoordinator(openStoreDb(), seeded.keyA, {
          ...origCoord,
          conversationId: 'conv-scale-001',
        });
        const patrolWorker = await patrolProjectScope(seeded.keyA, { manual: true, deps: wdDeps });
        assert.equal(patrolWorker.ok, true);
        assert.equal(patrolWorker.skipped, true);
        assert.equal(patrolWorker.reason, 'no_coordinator');
        assert.equal(lsCalls.length, 0);

        const preWorker = await consumePendingWatchdogAlertsForPreInvocation({
          key: seeded.keyA,
          workspacePath: env.repoA,
          conversationId: 'conv-scale-001',
        });
        assert.equal(preWorker, '');
        assert.equal(queryWatchdogThread(openStoreDb(), seeded.keyA, 'thr-001')?.pendingDelivery, true);
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Review fix [P1-2]: Win32 resolveScopeKeyVariants same-tx cache coherence, raw connection epoch sync, and all-archived mixed-case watermark protection', async () => {
  const env = makeHotpathEnv('pt-hp-scope-variants-');
  try {
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        const db = openStoreDb();
        const nowIso = '2026-12-01T02:00:00.000Z';

        // Raw database connection write must invalidate openStoreDb() cache stamp on any platform
        const rawCheckScope = normalizeKey(env.repoA);
        assert.equal(queryCoordinatorByScope(db, rawCheckScope), null);
        const dbFilePath = join(env.stateDir, DB_FILENAME);
        const rawConn = openRawDatabase(dbFilePath);
        try {
          runInWriteTransaction(rawConn, (txRaw) => {
            upsertCoordinator(txRaw, rawCheckScope, {
              key: rawCheckScope,
              conversationId: 'conv-raw-check',
              projectId: 'proj-raw-check',
              workspacePath: env.repoA,
              repoRoot: env.repoA,
              title: '[Coordinator] Raw Check',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          });
        } finally {
          rawConn.close();
        }
        assert.equal(queryCoordinatorByScope(db, rawCheckScope)?.conversationId, 'conv-raw-check');

        if (process.platform === 'win32') {
          // 1. Same-transaction lowercase read -> mixed-case write -> same-tx lowercase read before COMMIT
          const mixedTxScope = 'C:\\Users\\Mixed\\SameTxRepo';
          const lowerTxScope = 'c:\\users\\mixed\\sametxrepo';
          runInWriteTransaction(db, (txDb) => {
            assert.equal(queryCoordinatorByScope(txDb, lowerTxScope), null);
            assert.deepEqual(queryTasksByScope(txDb, lowerTxScope, { includeArchived: true }), []);

            upsertCoordinator(txDb, mixedTxScope, {
              key: mixedTxScope,
              conversationId: 'conv-mixed-tx',
              projectId: 'proj-mixed-tx',
              workspacePath: mixedTxScope,
              repoRoot: mixedTxScope,
              title: '[Coordinator] Mixed Tx',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            upsertTaskInDb(txDb, 'tsk-mixed-001', {
              taskKey: 'tsk-mixed-001',
              id: 'tsk-001',
              localId: 'tsk-001',
              projectSeq: 1,
              workspaceKey: mixedTxScope,
              projectId: 'proj-mixed-tx',
              coordinatorId: 'conv-mixed-tx',
              title: 'Mixed case tx task',
              status: 'active',
              threadIds: [],
              threadLinks: {},
              createdAt: nowIso,
              updatedAt: nowIso,
              statusUpdatedAt: nowIso,
            });

            // Must observe mixed-case rows inside the same open write tx under lowercase key
            assert.equal(queryCoordinatorByScope(txDb, lowerTxScope)?.conversationId, 'conv-mixed-tx');
            const txTasks = queryTasksByScope(txDb, lowerTxScope, { includeArchived: true });
            assert.equal(txTasks.length, 1);
            assert.equal(txTasks[0].taskKey, 'tsk-mixed-001');
          });

          // Raw connection mixed-case write visible from cached store connection
          const mixedRawScope = 'D:\\Work\\RawMixedRepo';
          const lowerRawScope = 'd:\\work\\rawmixedrepo';
          assert.equal(queryCoordinatorByScope(db, lowerRawScope), null);
          const rawDb2 = openRawDatabase(dbFilePath);
          try {
            runInWriteTransaction(rawDb2, (txRaw) => {
              upsertCoordinator(txRaw, mixedRawScope, {
                key: mixedRawScope,
                conversationId: 'conv-raw-mixed',
                projectId: 'proj-raw-mixed',
                workspacePath: mixedRawScope,
                repoRoot: mixedRawScope,
                title: '[Coordinator] Raw Mixed',
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            });
          } finally {
            rawDb2.close();
          }
          assert.equal(queryCoordinatorByScope(db, lowerRawScope)?.conversationId, 'conv-raw-mixed');

          // 2. All-archived mixed-case historical scope (no active rows, no coordinator) + sequence watermarks
          const histMixedThreadScope = 'C:\\Users\\Mixed\\ArchiveOnlyRepo';
          const histMixedTaskScope = 'c:\\Users\\MiXeD\\ArchiveOnlyRepo';
          const histUpperSeqScope = 'C:\\USERS\\MIXED\\ARCHIVEONLYREPO';
          const histLowerScope = 'c:\\users\\mixed\\archiveonlyrepo';
          runInWriteTransaction(db, (txDb) => {
            txDb
              .prepare(
                `INSERT INTO threads (
                  thread_id, project_seq, local_id, conversation_id, coordinator_id,
                  workspace_key, workspace_path, repo_root, project_id, title,
                  archived, archived_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
              )
              .run(
                'thr-hist-old-42',
                42,
                'thr-042',
                'conv-hist-old-42',
                'conv-hist-coord',
                histMixedThreadScope,
                histMixedThreadScope,
                histMixedThreadScope,
                'proj-hist',
                'Historical archived thread',
                nowIso,
                nowIso,
                nowIso,
              );
            upsertTaskInDb(txDb, 'tsk-hist-old-05', {
              taskKey: 'tsk-hist-old-05',
              id: 'tsk-005',
              localId: 'tsk-005',
              projectSeq: 5,
              workspaceKey: histMixedTaskScope,
              projectId: 'proj-hist',
              coordinatorId: 'conv-hist-coord',
              title: 'Historical archived task',
              status: 'archived',
              threadIds: ['thr-hist-old-42'],
              threadLinks: { 'thr-hist-old-42': { state: 'linked', updatedAt: nowIso } },
              createdAt: nowIso,
              updatedAt: nowIso,
              statusUpdatedAt: nowIso,
              archivedAt: nowIso,
            });
            txDb
              .prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val, updated_at) VALUES ('project_thread', ?, 42, ?)")
              .run(histUpperSeqScope, nowIso);
            txDb
              .prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val, updated_at) VALUES ('project_task', ?, 9, ?)")
              .run(histUpperSeqScope, nowIso);
          });

          const histTasks = queryTasksByScope(db, histLowerScope, { includeArchived: true });
          assert.equal(histTasks.length, 1);
          assert.equal(histTasks[0].taskKey, 'tsk-hist-old-05');
          assert.equal(queryArchivedTasksCountByScope(db, histLowerScope), 1);
          assert.equal(
            queryTaskByRefInScope(db, histLowerScope, 'tsk-005', { includeArchived: true })?.taskKey,
            'tsk-hist-old-05',
          );

          const allocThr = allocateAndInsertThreadInDb(
            db,
            ({ projectSeq, localId }) => ({
              threadId: `thr-hist-${projectSeq}`,
              projectSeq,
              localId,
              conversationId: `conv-hist-${projectSeq}`,
              coordinatorId: 'conv-hist-coord',
              workspaceKey: histLowerScope,
              workspacePath: histLowerScope,
              repoRoot: histLowerScope,
              title: 'Next hist thread',
              archived: false,
              createdAt: nowIso,
              updatedAt: nowIso,
            }),
            { scopeKey: histLowerScope, nowIso },
          );
          assert.equal(allocThr.projectSeq, 43);
          assert.equal(allocThr.localId, '#43');

          const allocTsk = allocateAndCreateTaskWithLinksInDb(db, {
            scopeKey: histLowerScope,
            nowIso,
            taskBuilderFn: ({ projectSeq, localId }) => ({
              taskKey: `tsk-hist-${projectSeq}`,
              id: localId,
              localId,
              projectSeq,
              workspaceKey: histLowerScope,
              coordinatorId: 'conv-hist-coord',
              title: 'Next hist task',
              status: 'active',
              threadIds: [],
              threadLinks: {},
              createdAt: nowIso,
              updatedAt: nowIso,
              statusUpdatedAt: nowIso,
            }),
          });
          assert.equal(allocTsk.task.projectSeq, 10);
          assert.equal(allocTsk.task.localId, 'tsk-010');

          // 3. Mixed-case old archived thread coexisting with lowercase new archived thread:
          // countArchivedThreadsByScope, queryArchivedThreadsPage, and queryArchivedDigestRowsByScope must return BOTH
          const coexistMixedScope = 'C:\\Users\\Mixed\\CoexistArchRepo';
          const coexistLowerScope = 'c:\\users\\mixed\\coexistarchrepo';
          const olderIso = '2026-11-30T01:00:00.000Z';
          const newerIso = '2026-12-01T01:00:00.000Z';
          runInWriteTransaction(db, (txDb) => {
            const stmt = txDb.prepare(
              `INSERT INTO threads (
                thread_id, project_seq, local_id, conversation_id, coordinator_id,
                workspace_key, workspace_path, repo_root, project_id, title,
                archived, archived_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
            );
            stmt.run(
              'thr-coex-old',
              1,
              'thr-001',
              'conv-coex-old',
              'conv-coex-coord',
              coexistMixedScope,
              coexistMixedScope,
              coexistMixedScope,
              'proj-coex',
              'Older mixed-case archived thread',
              olderIso,
              olderIso,
              olderIso,
            );
            stmt.run(
              'thr-coex-new',
              2,
              'thr-002',
              'conv-coex-new',
              'conv-coex-coord',
              coexistLowerScope,
              coexistLowerScope,
              coexistLowerScope,
              'proj-coex',
              'Newer lowercase archived thread',
              newerIso,
              newerIso,
              newerIso,
            );
          });

          assert.equal(countArchivedThreadsByScope(db, coexistLowerScope), 2);
          const coexistPage = queryArchivedThreadsPage(db, coexistLowerScope, { limit: 10, offset: 0 });
          assert.equal(coexistPage.length, 2);
          assert.deepEqual(
            coexistPage.map((r) => r.threadId),
            ['thr-coex-new', 'thr-coex-old'],
          );
          const coexistDigests = queryArchivedDigestRowsByScope(db, coexistLowerScope);
          assert.equal(coexistDigests.length, 2);
          assert.deepEqual(
            coexistDigests.map((r) => r.thread_id).sort(),
            ['thr-coex-new', 'thr-coex-old'],
          );
        }
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Review fixes [P2-1] & [P2-3]: saveSettingsWithFastResponse & clearThreadWorktreeFields avoid full snapshots and archived_at stays consistent across archive/unarchive', async () => {
  const env = makeHotpathEnv('pt-hp-p2-review-');
  try {
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        const seeded = seedProductionScaleDb(env);

        // [P2-1] saveSettingsWithFastResponse runs with zero full-snapshot read/write
        resetDbPerfStats();
        resetStorePerfCaches();
        const saveRes = await saveSettingsWithFastResponse(
          { scope: 'global', watchdog: { patrolIntervalSec: 45 } },
          { resolveScopeTimeoutMs: 50, catalogTimeoutMs: 50, effectiveTimeoutMs: 50 },
        );
        assert.equal(saveRes.ok, true);
        let perf = getStorePerfCounters();
        assert.equal(perf.dbFullSnapshotReads, 0, 'saveSettingsWithFastResponse must avoid full-snapshot reads');
        assert.equal(perf.dbFullSnapshotWrites, 0, 'saveSettingsWithFastResponse must avoid full-snapshot writes');

        // [P2-1] + [P2-3] archiveThread clears missing worktree fields via clearThreadWorktreeFields without full snapshot I/O and writes archived_at
        updateThreadFieldsOptimistic(openStoreDb(), 'thr-005', {
          worktreePath: join(env.root, 'missing-wt-005'),
          worktreeBranch: 'thread/thr-005',
        });
        resetDbPerfStats();
        resetStorePerfCaches();
        const arch5 = await archiveThread('thr-005', {
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          removeWorktree: true,
          deleteBranch: false,
        });
        assert.equal(arch5.ok, true);
        perf = getStorePerfCounters();
        assert.equal(perf.dbFullSnapshotReads, 0, 'archiveThread + clearThreadWorktreeFields must avoid full-snapshot reads');
        assert.equal(perf.dbFullSnapshotWrites, 0, 'archiveThread + clearThreadWorktreeFields must avoid full-snapshot writes');

        const row5 = queryThreadById(openStoreDb(), 'thr-005');
        assert.equal(row5.archived, true);
        assert.ok(row5.archivedAt && !Number.isNaN(Date.parse(row5.archivedAt)));
        assert.equal(row5.worktreePath, '');

        // Archive thr-006 slightly later so archived_at strictly orders thr-006 first
        await new Promise((r) => setTimeout(r, 25));
        const arch6 = await archiveThread('thr-006', {
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-alpha',
          removeWorktree: false,
          deleteBranch: false,
        });
        assert.equal(arch6.ok, true);
        const row6 = queryThreadById(openStoreDb(), 'thr-006');
        assert.ok(row6.archivedAt && row6.archivedAt > row5.archivedAt);

        const pageTop = queryArchivedThreadsPage(openStoreDb(), seeded.keyA, { offset: 0, limit: 3 });
        assert.equal(pageTop[0].threadId, 'thr-006');
        assert.equal(pageTop[1].threadId, 'thr-005');

        // [P2-3] Restore thr-006 to active via sendThreadMessage follow-up -> clears archived_at
        const lsServer = http.createServer((req, res) => {
          let body = '';
          req.on('data', (chunk) => {
            body += chunk;
          });
          req.on('end', () => {
            const payload = body ? JSON.parse(body) : {};
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/product.v1.ConversationService/GetConversation') {
              const cid = String(payload.conversationId || '');
              res.end(
                JSON.stringify({
                  conversation: {
                    id: cid,
                    state: {
                      runState: 'RUN_STATE_IDLE',
                      updateTime: '2026-12-01T00:30:00Z',
                    },
                    annotations: { archived: cid !== 'conv-scale-006' },
                  },
                }),
              );
              return;
            }
            if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
              res.end(JSON.stringify({}));
              return;
            }
            if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
              res.end(JSON.stringify({ generatorMetadata: [] }));
              return;
            }
            if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
              res.end(JSON.stringify({ clientModelConfigs: [] }));
              return;
            }
            res.statusCode = 404;
            res.end('{}');
          });
        });
        await new Promise((resolveListen) => lsServer.listen(0, '127.0.0.1', resolveListen));
        const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
        const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
        try {
          process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
          process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-p2-review';
          resetLsEndpointCache();
          await sendThreadMessage({
            threadId: 'thr-006',
            message: 'Resume archived thread after inspection',
            workspacePath: env.repoA,
            coordinatorId: 'conv-coord-alpha',
          });
        } finally {
          if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
          else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
          if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
          else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
          resetLsEndpointCache();
          await new Promise((resolveClose) => lsServer.close(resolveClose));
        }
        const restored6 = queryThreadById(openStoreDb(), 'thr-006');
        assert.equal(restored6.archived, false);
        assert.equal(restored6.archivedAt, '');
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Review thr-337 Round 1 fixes [P1-1][P1-2][P1-3][P2-1]: targeted SQLite self-heal, zero-snapshot send/cancel/codex-exit, Win32 watchdog/decision variants, and O(1) caller lookup', async () => {
  const env = makeHotpathEnv('pt-hp-r337-');
  try {
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        const keyA = normalizeKey(env.repoA);
        const nowIso = '2026-12-01T12:00:00.000Z';

        // 1. [P1-1] loadRegistry() self-healing uses targeted SQL updates with zero full-snapshot writes
        //    and never overwrites concurrent sibling thread or decision rows
        const targetMemPath = join(env.stateDir, 'memories', 'alpha.md');
        const legacyMemPath = join(env.appDataDir, 'project-threads', 'memories', 'alpha.md');
        const targetRunDir = join(env.stateDir, 'codex-runs', 'thr-heal-codex');
        const targetEventsFile = join(targetRunDir, 'events.jsonl');
        const legacyRunDir = join(env.appDataDir, 'project-threads', 'codex-runs', 'thr-heal-codex');
        const legacyEventsFile = join(legacyRunDir, 'events.jsonl');
        mkdirSync(join(env.stateDir, 'memories'), { recursive: true });
        writeFileSync(targetMemPath, '# Memory\n', 'utf8');
        mkdirSync(targetRunDir, { recursive: true });
        writeFileSync(
          targetEventsFile,
          JSON.stringify({ type: 'turn.completed', createdAt: nowIso }) + '\n',
          'utf8',
        );

        const pollutedKey = join(env.geminiDir, 'config', 'plugins', 'apt');
        const db = openStoreDb();
        writeRegistrySnapshotToDb(
          db,
          {
            seq: 10,
            decisionSeq: 1,
            coordinators: {
              [pollutedKey]: {
                key: pollutedKey,
                conversationId: 'conv-polluted',
                workspacePath: pollutedKey,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              [keyA]: {
                key: keyA,
                conversationId: 'conv-coord-heal',
                projectId: 'proj-heal',
                workspacePath: env.repoA,
                repoRoot: env.repoA,
                memoryPath: legacyMemPath,
                title: '[Coordinator] Heal',
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            },
            threads: {
              'thr-heal-codex': {
                threadId: 'thr-heal-codex',
                projectSeq: 1,
                localId: 'thr-001',
                conversationId: 'codex:thr-heal-codex',
                coordinatorId: 'conv-coord-heal',
                workspaceKey: keyA,
                workspacePath: env.repoA,
                repoRoot: env.repoA,
                engine: 'codex',
                title: 'Codex Heal Thread',
                runState: 'RUN_STATE_IDLE',
                bucket: 'idle',
                archived: false,
                codex: {
                  runDir: legacyRunDir,
                  eventsFile: legacyEventsFile,
                  turnSeq: 1,
                  exitedTurnSeq: 1,
                  exitedAt: nowIso,
                },
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              'thr-heal-sibling': {
                threadId: 'thr-heal-sibling',
                projectSeq: 2,
                localId: 'thr-002',
                conversationId: 'conv-heal-sib',
                coordinatorId: 'conv-coord-heal',
                workspaceKey: keyA,
                workspacePath: env.repoA,
                repoRoot: env.repoA,
                engine: 'antigravity',
                title: 'Sibling Concurrent Title',
                runState: 'RUN_STATE_RUNNING',
                bucket: 'working',
                archived: false,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            },
            decisions: {
              'dec-keep-001': {
                id: 'dec-keep-001',
                workspaceKey: keyA,
                coordinatorId: 'conv-coord-heal',
                threadId: 'thr-heal-sibling',
                source: 'explicit',
                title: 'Keep concurrent decision',
                status: 'pending',
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            },
          },
          { countPerf: false },
        );

        // Update sibling row & decision in raw connection right before loadRegistry() self-heal runs
        const dbFilePath = join(env.stateDir, DB_FILENAME);
        const rawDb = openRawDatabase(dbFilePath);
        try {
          runInWriteTransaction(rawDb, (txRaw) => {
            txRaw
              .prepare('UPDATE threads SET title = ?, row_version = 99 WHERE thread_id = ?')
              .run('Concurrent Raw Sibling Update', 'thr-heal-sibling');
          });
        } finally {
          rawDb.close();
        }

        resetDbPerfStats();
        resetStorePerfCaches();
        const healedReg = loadRegistry({ bypassCache: true });
        const healPerf = getStorePerfCounters();
        assert.equal(
          healPerf.dbFullSnapshotWrites,
          0,
          'loadRegistry() self-healing must NOT call full-snapshot saveRegistry / writeRegistrySnapshotToDb',
        );
        assert.equal(pollutedKey in healedReg.coordinators, false);
        assert.equal(healedReg.coordinators[keyA].memoryPath, targetMemPath);
        assert.equal(healedReg.threads['thr-heal-codex'].codex.runDir, targetRunDir);
        assert.equal(healedReg.threads['thr-heal-codex'].codex.eventsFile, targetEventsFile);
        assert.equal(queryCoordinatorByScope(openStoreDb(), pollutedKey), null);
        assert.equal(queryCoordinatorByScope(openStoreDb(), keyA)?.memoryPath, targetMemPath);
        const sibAfter = queryThreadById(openStoreDb(), 'thr-heal-sibling');
        assert.equal(sibAfter.title, 'Concurrent Raw Sibling Update');
        assert.equal(sibAfter.rowVersion, 99);
        assert.equal(queryDecisionsByScope(openStoreDb(), keyA).length, 1);

        // Inside mutateRegistry() (registryWriteDepth > 0), self-heal skips extra inner write before outer saveRegistry()
        updateThreadFieldsOptimistic(openStoreDb(), 'thr-heal-codex', {
          codex: { runDir: legacyRunDir, eventsFile: legacyEventsFile, turnSeq: 1, exitedTurnSeq: 1, exitedAt: nowIso },
        });
        resetDbPerfStats();
        resetStorePerfCaches();
        mutateRegistry((r) => {
          assert.equal(r.threads['thr-heal-codex'].codex.runDir, targetRunDir);
        });
        assert.equal(getStorePerfCounters().dbFullSnapshotWrites, 1);

        // 2. [P1-2] sendThreadMessage (Antigravity plain + override + Codex) & cancelThread & handleCodexTurnExit
        //    all execute with ZERO full-snapshot reads or writes and indexed coordinator checks
        const capturedSendReqs = [];
        const lsServer = http.createServer((req, res) => {
          let body = '';
          req.on('data', (c) => {
            body += c;
          });
          req.on('end', () => {
            const payload = body ? JSON.parse(body) : {};
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/product.v1.ConversationService/GetConversation') {
              const cid = String(payload.conversationId || '');
              res.end(
                JSON.stringify({
                  conversation: {
                    id: cid,
                    state: { runState: 'RUN_STATE_IDLE', updateTime: nowIso },
                    annotations: { archived: false },
                  },
                }),
              );
              return;
            }
            if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
              capturedSendReqs.push(payload);
              res.end(JSON.stringify({}));
              return;
            }
            if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
              res.end(
                JSON.stringify({
                  generatorMetadata: [
                    {
                      stepIndices: [1],
                      chatModel: {
                        model: 'MODEL_PLACEHOLDER_M528',
                        responseModel: 'gemini-4-hydrogen-xhigh',
                        modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
                      },
                    },
                  ],
                }),
              );
              return;
            }
            if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
              res.end(
                JSON.stringify({
                  clientModelConfigs: [
                    {
                      label: 'Gemini 4 Hydrogen (XHigh)',
                      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
                      supportsImages: true,
                    },
                  ],
                }),
              );
              return;
            }
            if (req.url === '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation') {
              res.end(JSON.stringify({}));
              return;
            }
            res.statusCode = 404;
            res.end('{}');
          });
        });
        await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
        const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
        const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
        try {
          process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lsServer.address().port}`;
          process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-thr337';
          resetLsEndpointCache();
          resetModelConfigCache();

          // Plain follow-up on worker thread -> unlocks customAgentSpec with 0 full-snapshot I/O
          resetDbPerfStats();
          resetStorePerfCaches();
          await sendThreadMessage({
            threadId: 'thr-heal-sibling',
            message: 'Plain hotpath follow-up',
            workspacePath: env.repoA,
            coordinatorId: 'conv-coord-heal',
          });
          let sendPerf = getStorePerfCounters();
          assert.equal(sendPerf.dbFullSnapshotReads, 0, 'sendThreadMessage plain must avoid full snapshot reads');
          assert.equal(sendPerf.dbFullSnapshotWrites, 0, 'sendThreadMessage plain must avoid full snapshot writes');
          assert.deepEqual(capturedSendReqs.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

          // Model-override follow-up -> 0 full-snapshot I/O
          resetDbPerfStats();
          resetStorePerfCaches();
          await sendThreadMessage({
            threadId: 'thr-heal-sibling',
            message: 'Override hotpath follow-up',
            model: 'MODEL_PLACEHOLDER_M528',
            modelEnum: 'MODEL_PLACEHOLDER_M528',
            workspacePath: env.repoA,
            coordinatorId: 'conv-coord-heal',
          });
          sendPerf = getStorePerfCounters();
          assert.equal(sendPerf.dbFullSnapshotReads, 0, 'sendThreadMessage override must avoid full snapshot reads');
          assert.equal(sendPerf.dbFullSnapshotWrites, 0, 'sendThreadMessage override must avoid full snapshot writes');
          assert.deepEqual(capturedSendReqs.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

          // Worker thread whose conversationId matches retired coordinator gets customAgentSpec stripped without full read
          upsertCoordinator(openStoreDb(), keyA, {
            ...queryCoordinatorByScope(openStoreDb(), keyA),
            retiredCoordinatorIds: ['conv-heal-sib'],
          });
          await sendThreadMessage({
            threadId: 'thr-heal-sibling',
            message: 'Retired coordinator check',
            workspacePath: env.repoA,
            coordinatorId: 'conv-coord-heal',
          });
          assert.equal('customAgentSpec' in capturedSendReqs.at(-1), false);

          // cancelThread -> 0 full-snapshot I/O
          resetDbPerfStats();
          resetStorePerfCaches();
          const cancelRes = await cancelThread({
            threadId: 'thr-heal-sibling',
            workspacePath: env.repoA,
            coordinatorId: 'conv-coord-heal',
          });
          assert.equal(cancelRes.ok, true);
          const cancelPerf = getStorePerfCounters();
          assert.equal(cancelPerf.dbFullSnapshotReads, 0, 'cancelThread must avoid full snapshot reads');
          assert.equal(cancelPerf.dbFullSnapshotWrites, 0, 'cancelThread must avoid full snapshot writes');
        } finally {
          if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
          else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
          if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
          else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
          resetLsEndpointCache();
          resetModelConfigCache();
          await new Promise((r) => lsServer.close(r));
        }

        // Codex sendThreadMessage + handleCodexTurnExit -> 0 full-snapshot reads/writes
        let capturedOnExit = null;
        resetDbPerfStats();
        resetStorePerfCaches();
        const codexSendRes = await sendThreadMessage({
          threadId: 'thr-heal-codex',
          message: 'Codex hotpath turn',
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-heal',
          codexDeps: {
            resolveCodexExecutable: () => ({
              found: true,
              binaryPath: 'codex',
              spawnTarget: { command: 'codex', argsPrefix: [] },
            }),
            execFileFn: (_cmd, _args, _opts, cb) =>
              cb(null, JSON.stringify({ models: [{ slug: 'gpt-5.3-codex' }] }), ''),
            isPidAlive: () => false,
            spawnCodexTurn: ({ onExit, eventsFilePath }) => {
              capturedOnExit = async () => {
                writeFileSync(
                  eventsFilePath,
                  JSON.stringify({
                    type: 'item.completed',
                    item: { type: 'agent_message', text: 'Done\n\n### Thread Summary\nCodex ok.' },
                  }) +
                    '\n' +
                    JSON.stringify({ type: 'turn.completed', createdAt: new Date().toISOString() }) +
                    '\n',
                  'utf8',
                );
                onExit({ code: 0, signal: '' });
              };
              return { pid: 445566, pidStartedAt: new Date().toISOString(), spawnCommand: 'codex exec' };
            },
          },
        });
        assert.equal(codexSendRes.ok, true);
        let codexPerf = getStorePerfCounters();
        assert.equal(codexPerf.dbFullSnapshotReads, 0);
        assert.equal(codexPerf.dbFullSnapshotWrites, 0);

        resetDbPerfStats();
        resetStorePerfCaches();
        await capturedOnExit();
        await new Promise((r) => setTimeout(r, 80));
        codexPerf = getStorePerfCounters();
        assert.equal(codexPerf.dbFullSnapshotReads, 0, 'handleCodexTurnExit must avoid full snapshot reads');
        assert.equal(codexPerf.dbFullSnapshotWrites, 0, 'handleCodexTurnExit must avoid full snapshot writes');
        const exitedCodex = queryThreadById(openStoreDb(), 'thr-heal-codex');
        assert.equal(exitedCodex.runState, 'RUN_STATE_IDLE');

        // 3. [P2-1] hasScopeThreadMatchingCallerInDb covers both active & archived threads cleanly with O(1) query
        await archiveThread('thr-heal-codex', {
          workspacePath: env.repoA,
          coordinatorId: 'conv-coord-heal',
          removeWorktree: false,
        });
        assert.equal(hasScopeThreadMatchingCallerInDb(openStoreDb(), keyA, 'codex:thr-heal-codex'), true);
        assert.equal(hasScopeThreadMatchingCallerInDb(openStoreDb(), keyA, 'conv-coord-heal'), true);
        assert.equal(hasScopeThreadMatchingCallerInDb(openStoreDb(), env.repoB, 'conv-coord-heal'), false);

        // 4. [P1-3] Win32 mixed-case resolveScopeKeyVariants across watchdog_scopes/threads, decisions, dismissed_auto_decisions
        if (process.platform === 'win32') {
          const mixedScopeA = 'C:\\Users\\Mixed\\WatchdogCaseRepo';
          const lowerScopeA = 'c:\\users\\mixed\\watchdogcaserepo';
          const mixedScopeB = 'C:\\Users\\Mixed\\ReverseCaseRepo';
          const lowerScopeB = 'c:\\users\\mixed\\reversecaserepo';

          upsertCoordinator(openStoreDb(), mixedScopeA, {
            key: mixedScopeA,
            conversationId: 'coord-wd-mix-a',
            workspacePath: mixedScopeA,
            repoRoot: mixedScopeA,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          upsertCoordinator(openStoreDb(), lowerScopeB, {
            key: lowerScopeB,
            conversationId: 'coord-wd-rev-b',
            workspacePath: lowerScopeB,
            repoRoot: lowerScopeB,
            createdAt: nowIso,
            updatedAt: nowIso,
          });

          runInWriteTransaction(openStoreDb(), (txDb) => {
            txDb
              .prepare(
                `INSERT INTO threads (thread_id, project_seq, local_id, conversation_id, coordinator_id, workspace_key, run_state, bucket, archived, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'RUN_STATE_RUNNING', 'working', 0, ?, ?)`,
              )
              .run('thr-wd-mix-a', 1, 'thr-001', 'conv-wd-mix-a', 'coord-wd-mix-a', mixedScopeA, nowIso, nowIso);
            txDb
              .prepare(
                `INSERT INTO threads (thread_id, project_seq, local_id, conversation_id, coordinator_id, workspace_key, run_state, bucket, archived, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'RUN_STATE_RUNNING', 'working', 0, ?, ?)`,
              )
              .run('thr-wd-rev-b', 1, 'thr-001', 'conv-wd-rev-b', 'coord-wd-rev-b', lowerScopeB, nowIso, nowIso);
          });

          // Case A: thread uses MixedCase while watchdog_scopes & watchdog_threads use lowercase
          upsertWatchdogScopeInDb(openStoreDb(), lowerScopeA, {
            coordinatorId: 'coord-wd-mix-a',
            updatedAt: nowIso,
          });
          upsertWatchdogThreadInDb(openStoreDb(), lowerScopeA, 'thr-wd-mix-a', {
            state: 'stalled',
            stalled: true,
            stallReason: 'no_progress_running',
            pendingDelivery: true,
            deliveryClaimToken: 'tok-stale-a',
            updatedAt: nowIso,
          });
          // Case B: thread uses lowercase while watchdog_scopes, watchdog_threads, decisions & dismissed_auto use MixedCase
          upsertWatchdogScopeInDb(openStoreDb(), mixedScopeB, {
            coordinatorId: 'coord-wd-rev-b',
            updatedAt: nowIso,
          });
          upsertWatchdogThreadInDb(openStoreDb(), mixedScopeB, 'thr-wd-rev-b', {
            state: 'stalled',
            stalled: true,
            stallReason: 'no_progress_running',
            pendingDelivery: true,
            deliveryClaimToken: 'tok-stale-b',
            updatedAt: nowIso,
          });
          upsertDecisionInDb(openStoreDb(), {
            id: 'dec-wd-rev-1',
            workspaceKey: mixedScopeB,
            coordinatorId: 'coord-wd-rev-b',
            threadId: 'thr-wd-rev-b',
            source: 'explicit',
            title: 'Mixed case decision',
            status: 'pending',
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          upsertDismissedAutoDecisionInDb(openStoreDb(), 'thr-wd-rev-b:worktree_merge_ready', {
            key: 'thr-wd-rev-b:worktree_merge_ready',
            workspaceKey: mixedScopeB,
            threadId: 'thr-wd-rev-b',
            autoKind: 'worktree_merge_ready',
            lastCommit: 'abc123',
            dismissedAt: nowIso,
          });

          // Queries by lowercase OR drive-flipped scope keys must match mixed-case rows cleanly
          assert.equal(queryWatchdogStateByScope(openStoreDb(), mixedScopeA)?.threads?.['thr-wd-mix-a']?.stalled, true);
          assert.equal(queryWatchdogStateByScope(openStoreDb(), lowerScopeB)?.threads?.['thr-wd-rev-b']?.stalled, true);
          assert.equal(queryDecisionsByScope(openStoreDb(), lowerScopeB).length, 1);
          assert.equal(
            Object.keys(queryDismissedAutoDecisionsByScope(openStoreDb(), lowerScopeB)).length,
            1,
          );
          assert.equal(hasScopeThreadMatchingCallerInDb(openStoreDb(), lowerScopeA, 'conv-wd-mix-a'), true);

          // Cancel BOTH threads -> must clear stalled, pendingDelivery & deliveryClaimToken cleanly despite casing difference
          await cancelThread({
            threadId: 'thr-wd-mix-a',
            workspaceKey: mixedScopeA,
            coordinatorId: 'coord-wd-mix-a',
            deps: { resolveLsEndpoint: () => null, getConversation: async () => null },
          });
          await cancelThread({
            threadId: 'thr-wd-rev-b',
            workspaceKey: lowerScopeB,
            coordinatorId: 'coord-wd-rev-b',
            deps: { resolveLsEndpoint: () => null, getConversation: async () => null },
          });

          const wdAfterCancelA = queryWatchdogStateByScope(openStoreDb(), mixedScopeA)?.threads?.['thr-wd-mix-a'];
          const wdAfterCancelB = queryWatchdogStateByScope(openStoreDb(), lowerScopeB)?.threads?.['thr-wd-rev-b'];
          assert.equal(wdAfterCancelA?.state, 'cleared');
          assert.equal(wdAfterCancelA?.stalled, false);
          assert.equal(wdAfterCancelA?.pendingDelivery, false);
          assert.equal(wdAfterCancelA?.deliveryClaimToken, '');
          assert.equal(wdAfterCancelB?.state, 'cleared');
          assert.equal(wdAfterCancelB?.stalled, false);
          assert.equal(wdAfterCancelB?.pendingDelivery, false);
          assert.equal(wdAfterCancelB?.deliveryClaimToken, '');
        }
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});
