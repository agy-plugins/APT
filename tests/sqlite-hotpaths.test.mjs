import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  claimCompletionSyncLocksInDb,
  claimWatchdogDeliveryInDb,
  countArchivedThreadsByScope,
  deleteExternalCodexArchivesInDb,
  openStoreDb,
  queryActiveThreadsByScope,
  queryArchivedThreadsPage,
  queryCompletionSyncLocksByThread,
  queryCoordinatorByScope,
  queryExternalArchivesByScope,
  queryThreadById,
  resetDbPerfStats,
  rollbackWatchdogDeliveryInDb,
  updateThreadFieldsOptimistic,
  upsertCoordinator,
  upsertExternalCodexArchivesInDb,
  upsertWatchdogScopeInDb,
  upsertWatchdogThreadInDb,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import {
  archiveExternalCodexSessionsInStore,
  unarchiveExternalCodexSessionsInStore,
} from '../lib/engines/codex-external-archives.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  assertNotRetiredCoordinator,
  buildCachedStateSnapshot,
  getStorePerfCounters,
  getThreadDetail,
  manageTasks,
  markThreadRead,
  normalizeKey,
  resetStorePerfCaches,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import {
  consumePendingWatchdogAlertsForPreInvocation,
  patrolProjectScope,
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
        directiveVersion: 20,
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
        directiveVersion: 20,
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
        assert.ok(snapMs < 25, `Expected cold buildCachedStateSnapshot < 25ms on 340 threads, got ${snapMs.toFixed(3)}ms`);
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
