import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  closeStoreDb,
  CURRENT_SCHEMA_VERSION,
  DB_FILENAME,
  openRawDatabase,
  openStoreDb,
  runInWriteTransaction,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import {
  archiveExternalCodexSessionsInStore,
  EXTERNAL_CODEX_ARCHIVES_FILENAME,
  normalizeArchiveScopeKey,
  readExternalCodexArchives,
} from '../lib/engines/codex-external-archives.mjs';
import {
  ensureSqliteMigrated,
  exportDatabaseToLegacyJson,
  getLastSqliteMigrationError,
  LEGACY_PRE_SQLITE_BAK_SUFFIX,
  readSqliteMigrationMarker,
  resetSqliteMigrationCache,
  SQLITE_ALT_STAGING_PREFIX,
  SQLITE_MIGRATION_LOCK_FILENAME,
  SQLITE_MIGRATION_MARKER_FILENAME,
  SQLITE_STAGING_PREFIX,
} from '../lib/sqlite-migration.mjs';
import { loadRegistry, normalizeKey, saveRegistry } from '../lib/store.mjs';

const execFileAsync = promisify(execFile);
const WORKTREE_ROOT = join(import.meta.dirname, '..');
const DB_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'db.mjs')).href;
const STORE_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'store.mjs')).href;

function makeIsolatedEnv(t, prefix = 'pt-sqlite-mig-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  resetSqliteMigrationCache();

  t.after(() => {
    resetSqliteMigrationCache();
    try {
      closeStoreDb();
    } catch {
      // Ignore close failure during teardown
    }
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    removeTestTempDir(root);
  });

  return { root, geminiDir, appDataDir, stateDir };
}

function buildRichLegacyFixture(stateDir, root) {
  const scopeA = join(root, 'repo-alpha');
  const scopeB = join(root, 'repo-beta');
  const scopeKeyA = normalizeKey(scopeA);
  const scopeKeyB = normalizeKey(scopeB);
  const archiveScopeA = normalizeArchiveScopeKey(scopeA);
  const nowMs = Date.now();
  const relIso = (offsetMs) => new Date(nowMs + offsetMs).toISOString();
  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;
  const nowIso = relIso(-5 * MINUTE_MS);
  const recentUnlinkedIso = relIso(-2 * DAY_MS);
  const expiredClaimIso = relIso(-10 * DAY_MS);
  const createdThreeDaysAgoIso = relIso(-3 * DAY_MS - 10 * HOUR_MS);
  const createdTwoDaysAgoIso = relIso(-2 * DAY_MS - 10 * HOUR_MS);
  const createdOneDayAgoIso = relIso(-1 * DAY_MS - 10 * HOUR_MS);

  const registry = {
    version: 1,
    seq: 45,
    decisionSeq: 12,
    projectSeqs: {
      [scopeKeyA]: 18,
      [scopeKeyB]: 7,
    },
    taskSeqs: {
      [scopeKeyA]: 4,
      [scopeKeyB]: 2,
    },
    coordinators: {
      [scopeKeyA]: {
        key: scopeKeyA,
        conversationId: 'conv-coord-alpha',
        projectId: 'proj-alpha',
        projectName: 'Alpha Project',
        workspacePath: scopeA,
        repoRoot: scopeA,
        defaultBranch: 'dev',
        environmentId: 'env-local',
        groupId: 'grp-1',
        memoryPath: join(scopeA, '.agents', 'rules', 'project-memory.md'),
        title: '[Coordinator] Alpha',
        directiveVersion: 20,
        lastStepCount: 14,
        rebindSeq: 3,
        reboundAt: relIso(-2 * HOUR_MS),
        boundAt: createdThreeDaysAgoIso,
        retiredCoordinatorIds: ['conv-coord-alpha-old-1', 'conv-coord-alpha-old-2'],
        retiredNotified: {
          'conv-coord-alpha-old-1': {
            targetCoordinatorId: 'conv-coord-alpha',
            rebindSeq: 3,
            notifiedAt: relIso(-2 * DAY_MS - 9 * HOUR_MS),
            lastStepCount: 5,
          },
        },
        customCoordNote: 'preserve-me',
        createdAt: createdThreeDaysAgoIso,
        updatedAt: nowIso,
      },
      [scopeKeyB]: {
        key: scopeKeyB,
        conversationId: 'conv-coord-beta',
        projectId: 'proj-beta',
        projectName: 'Beta Project',
        workspacePath: scopeB,
        repoRoot: scopeB,
        defaultBranch: 'main',
        createdAt: createdTwoDaysAgoIso,
        updatedAt: nowIso,
      },
    },
    tasks: {
      [`${scopeKeyA}::tsk-001`]: {
        taskKey: `${scopeKeyA}::tsk-001`,
        taskId: 'tsk-001',
        localId: 'tsk-001',
        taskSeq: 1,
        workspaceKey: scopeKeyA,
        projectId: 'proj-alpha',
        coordinatorId: 'conv-coord-alpha',
        title: 'Task Alpha 1',
        description: 'Migration roundtrip task',
        status: 'active',
        sourceType: 'issue',
        sourceRef: '#45',
        threadLinks: {
          'thr-alpha-1': { state: 'linked', updatedAt: nowIso },
          'thr-alpha-removed': { state: 'unlinked', updatedAt: recentUnlinkedIso },
        },
        createdAt: createdTwoDaysAgoIso,
        updatedAt: nowIso,
      },
      [`${scopeKeyB}::tsk-002`]: {
        taskKey: `${scopeKeyB}::tsk-002`,
        taskId: 'tsk-002',
        localId: 'tsk-002',
        taskSeq: 2,
        workspaceKey: scopeKeyB,
        projectId: 'proj-beta',
        coordinatorId: 'conv-coord-beta',
        title: 'Archived Task Beta',
        status: 'archived',
        archivedAt: nowIso,
        threadLinks: {},
        createdAt: createdTwoDaysAgoIso,
        updatedAt: nowIso,
      },
    },
    threads: {
      'thr-alpha-1': {
        threadId: 'thr-alpha-1',
        projectSeq: 18,
        localId: 'thr-018',
        displayId: 'thr-018',
        conversationId: 'conv-thr-alpha-1',
        coordinatorId: 'conv-coord-alpha',
        workspaceKey: scopeKeyA,
        workspacePath: scopeA,
        repoRoot: scopeA,
        title: 'Active Worker Thread',
        taskPrompt: 'Implement SQLite WAL migration',
        threadType: 'worktree',
        engine: 'codex',
        createWorktree: true,
        worktreePath: join(root, 'wt', 'thr-018'),
        branch: 'thread/thr-018-wal',
        baseBranch: 'dev',
        taskId: `${scopeKeyA}::tsk-001`,
        archived: false,
        runState: 'RUN_STATE_IDLE',
        needsUserAction: false,
        model: 'openai/gpt-5.3-codex',
        requestedModel: 'openai/gpt-5.3-codex',
        resolvedModel: 'openai/gpt-5.3-codex',
        modelDisplayName: 'GPT-5.3 Codex - High',
        modelSwitchBaselineGenCount: -1,
        pendingModelSwitch: { targetModel: 'gpt-5.4', requestedAt: nowIso },
        lastSummary: '### 线程总结\nMigrated cleanly',
        completionSummary: 'Done',
        lastSyncedStepIndex: 12,
        reboundBaselineStepIndex: 4,
        reboundBaselineAt: relIso(-3 * HOUR_MS),
        coordinatorRebindSeq: 2,
        coordinatorReboundAt: relIso(-3 * HOUR_MS + MINUTE_MS),
        pushedToCoordinatorAt: nowIso,
        notifiedCoordinatorAt: nowIso,
        git: { aheadCount: 2, dirty: false, merged: false, lastCommit: 'abc1234' },
        codex: { sessionId: '019a0000-1111-7000-8000-000000000101', reasoningEffort: 'high' },
        usage: { totalTokens: 12345 },
        duration: { totalMs: 42000 },
        stepsList: [{ title: 'Step 1', status: 'done' }],
        pendingUserMessages: [{ id: 'msg-1', text: 'check', queuedAt: nowIso }],
        createdAt: createdOneDayAgoIso,
        updatedAt: nowIso,
      },
      'thr-alpha-archived': {
        threadId: 'thr-alpha-archived',
        projectSeq: 17,
        localId: 'thr-017',
        displayId: 'thr-017',
        conversationId: 'conv-thr-alpha-arch',
        coordinatorId: 'conv-coord-alpha',
        workspaceKey: scopeKeyA,
        workspacePath: scopeA,
        repoRoot: scopeA,
        title: 'Canceled Archived Thread',
        taskPrompt: 'Read-only audit',
        threadType: 'readonly',
        createWorktree: false,
        archived: true,
        runState: 'RUN_STATE_IDLE',
        canceledAt: relIso(-22 * HOUR_MS),
        canceledStepIndex: 3,
        bgTasksKilledAt: relIso(-22 * HOUR_MS + 1000),
        createdAt: createdTwoDaysAgoIso,
        updatedAt: relIso(-22 * HOUR_MS + 2000),
      },
    },
    decisions: {
      'dec-011': {
        id: 'dec-011',
        source: 'coordinator',
        workspaceKey: scopeKeyA,
        projectId: 'proj-alpha',
        coordinatorId: 'conv-coord-alpha',
        threadId: 'thr-alpha-1',
        threadLastCommit: '',
        resolvedThreadLastCommit: '',
        title: 'Merge Stage 1 PR?',
        summary: 'All tests passed',
        options: [
          { id: 'opt-1', label: 'Merge now' },
          { id: 'opt-2', label: 'Hold' },
        ],
        status: 'pending',
        sendingClaimToken: '',
        sendingClaimedAt: '',
        resolvedAt: '',
        resolvedOptionId: '',
        resolvedOptionLabel: '',
        resolvedCustomMessage: '',
        dismissedBy: '',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      'dec-012': {
        id: 'dec-012',
        source: 'worker',
        workspaceKey: scopeKeyB,
        projectId: 'proj-beta',
        coordinatorId: 'conv-coord-beta',
        threadId: '',
        threadLastCommit: '',
        resolvedThreadLastCommit: '',
        title: 'Dismissed decision audit test',
        summary: '',
        options: [{ id: 'opt-a', label: 'Ok' }],
        status: 'dismissed',
        sendingClaimToken: '',
        sendingClaimedAt: '',
        dismissedBy: 'user_board',
        resolvedOptionId: 'opt-a',
        resolvedOptionLabel: 'Ok',
        resolvedCustomMessage: 'Proceed cleanly',
        resolvedAt: nowIso,
        createdAt: createdOneDayAgoIso,
        updatedAt: nowIso,
      },
    },
    dismissedAutoDecisions: {
      'auto:thr-alpha-archived:merge': {
        key: 'auto:thr-alpha-archived:merge',
        workspaceKey: scopeKeyA,
        threadId: 'thr-alpha-archived',
        autoKind: 'merge',
        lastCommit: 'deadbeef',
        dismissedAt: nowIso,
        dismissedBy: 'user',
        resolution: 'dismissed',
        resolvedOptionId: 'skip',
        resolvedOptionLabel: 'Skip merge',
        customMessage: 'Later',
      },
    },
    inFlightAutoDecisions: {
      'inflight-fresh': {
        pid: process.pid,
        token: 'tok-fresh',
        state: 'sending',
        claimedAt: new Date(Date.now() - 1000).toISOString(),
        updatedAt: new Date(Date.now() - 1000).toISOString(),
      },
      'inflight-expired': {
        pid: 999999,
        token: 'tok-old',
        state: 'sending',
        claimedAt: expiredClaimIso,
        updatedAt: expiredClaimIso,
      },
    },
    watchdogState: {
      [scopeKeyA]: {
        coordinatorId: 'conv-coord-alpha',
        lastPatrolAt: nowIso,
        lastActiveCount: 1,
        lastStalledCount: 0,
        updatedAt: nowIso,
        threads: {
          'thr-alpha-1': {
            state: 'stalled',
            stalled: true,
            stalledSinceAt: relIso(-15 * MINUTE_MS),
            lastProgressAt: relIso(-16 * MINUTE_MS),
            stallReason: 'silent_process',
            pendingDelivery: true,
            deliveryState: 'pending',
            snoozedUntil: '',
            updatedAt: nowIso,
          },
        },
      },
    },
  };

  const archives = {
    version: 1,
    scopes: {
      [archiveScopeA]: {
        sessions: {
          '019a0000-2222-7000-8000-000000000201': {
            sessionId: '019a0000-2222-7000-8000-000000000201',
            archivedAt: relIso(-5 * HOUR_MS),
            title: 'External Codex Session 1',
            cwd: scopeA,
            branch: 'feat/ext',
            model: 'gpt-5.3-codex',
            matchedVia: 'worktree',
            createdAt: relIso(-6 * HOUR_MS),
            updatedAt: relIso(-5 * HOUR_MS - 30 * MINUTE_MS),
            fileSize: 8192,
            resumeCommand: 'codex resume 019a0000-2222-7000-8000-000000000201',
          },
        },
      },
    },
  };

  writeFileSync(join(stateDir, 'registry.json'), JSON.stringify(registry, null, 2), 'utf8');
  writeFileSync(
    join(stateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME),
    JSON.stringify(archives, null, 2),
    'utf8',
  );
  return { scopeKeyA, scopeKeyB, archiveScopeA, registry, archives };
}

test('7-step atomic lossless migration converts rich registry.json + external-codex-archives.json to apt.db, preserves .pre-sqlite.bak, keeps sync-claims intact, and round-trips via exportDatabaseToLegacyJson', (t) => {
  const { root, stateDir } = makeIsolatedEnv(t, 'pt-sqlite-mig-full-');
  const { scopeKeyA, archiveScopeA, registry, archives } = buildRichLegacyFixture(stateDir, root);
  const rawRegBefore = readFileSync(join(stateDir, 'registry.json'), 'utf8');
  const rawArchBefore = readFileSync(join(stateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME), 'utf8');

  // Legacy locks + untouched sync-claims sentinel
  writeFileSync(join(stateDir, 'registry.json.lock'), 'stale-lock', 'utf8');
  mkdirSync(join(stateDir, 'locks'), { recursive: true });
  writeFileSync(join(stateDir, 'locks', 'external-codex-archives.lock'), 'stale', 'utf8');
  const claimsDir = join(stateDir, 'sync-claims');
  mkdirSync(claimsDir, { recursive: true });
  const claimSentinel = join(claimsDir, 'thr-alpha-1-step-12.claim');
  writeFileSync(claimSentinel, '{"stepIndex":12}', 'utf8');

  const res = ensureSqliteMigrated(stateDir);
  assert.equal(res.status, 'migrated');
  assert.equal(res.migrated, true);

  // Originals backed up byte-for-byte, legacy locks cleaned, sync-claims untouched
  assert.equal(existsSync(join(stateDir, DB_FILENAME)), true);
  assert.equal(existsSync(join(stateDir, 'registry.json')), false);
  assert.equal(existsSync(join(stateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME)), false);
  assert.equal(readFileSync(join(stateDir, `registry.json${LEGACY_PRE_SQLITE_BAK_SUFFIX}`), 'utf8'), rawRegBefore);
  assert.equal(
    readFileSync(join(stateDir, `${EXTERNAL_CODEX_ARCHIVES_FILENAME}${LEGACY_PRE_SQLITE_BAK_SUFFIX}`), 'utf8'),
    rawArchBefore,
  );
  assert.equal(existsSync(join(stateDir, 'registry.json.lock')), false);
  assert.equal(existsSync(join(stateDir, 'locks')), false);
  assert.equal(readFileSync(claimSentinel, 'utf8'), '{"stepIndex":12}', 'Stage 1 MUST NOT remove sync-claims');

  const marker = readSqliteMigrationMarker(stateDir);
  assert.ok(marker);
  assert.equal(marker.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(marker.counts.coordinators, 2);
  assert.equal(marker.counts.threads, 2);
  assert.equal(marker.counts.tasks, 2);
  assert.equal(marker.counts.decisions, 2);
  assert.equal(marker.counts.externalCodexArchives, 1);

  // Verify PRAGMA integrity_check & strict schema parity via exportDatabaseToLegacyJson
  const exported = exportDatabaseToLegacyJson(stateDir);
  assert.equal(exported.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(exported.registry.seq, registry.seq);
  assert.equal(exported.registry.decisionSeq, registry.decisionSeq);
  assert.deepEqual(exported.registry.projectSeqs, registry.projectSeqs);
  assert.deepEqual(exported.registry.taskSeqs, registry.taskSeqs);
  assert.deepEqual(exported.registry.coordinators[scopeKeyA], registry.coordinators[scopeKeyA]);
  assert.deepEqual(exported.registry.tasks[`${scopeKeyA}::tsk-001`].threadLinks, registry.tasks[`${scopeKeyA}::tsk-001`].threadLinks);

  const expThr1 = exported.registry.threads['thr-alpha-1'];
  assert.equal(expThr1.title, registry.threads['thr-alpha-1'].title);
  assert.equal(expThr1.modelSwitchBaselineGenCount, -1);
  assert.deepEqual(expThr1.pendingModelSwitch, registry.threads['thr-alpha-1'].pendingModelSwitch);
  assert.deepEqual(expThr1.git, registry.threads['thr-alpha-1'].git);
  assert.deepEqual(expThr1.codex, registry.threads['thr-alpha-1'].codex);
  assert.deepEqual(expThr1.pendingUserMessages, registry.threads['thr-alpha-1'].pendingUserMessages);
  assert.equal('acknowledgedStepIndex' in expThr1, false);

  const expArchThr = exported.registry.threads['thr-alpha-archived'];
  assert.equal(expArchThr.canceledAt, registry.threads['thr-alpha-archived'].canceledAt);
  assert.equal(expArchThr.canceledStepIndex, 3);
  assert.equal(expArchThr.bgTasksKilledAt, registry.threads['thr-alpha-archived'].bgTasksKilledAt);
  assert.equal(expArchThr.lastSyncedStepIndex, undefined);

  assert.deepEqual(exported.registry.decisions['dec-011'], registry.decisions['dec-011']);
  assert.deepEqual(exported.registry.decisions['dec-012'], registry.decisions['dec-012']);
  assert.deepEqual(exported.registry.dismissedAutoDecisions, registry.dismissedAutoDecisions);
  const expWdThr = exported.registry.watchdogState[scopeKeyA].threads['thr-alpha-1'];
  assert.equal(expWdThr.stalled, true);
  assert.equal(expWdThr.stalledSinceAt, registry.watchdogState[scopeKeyA].threads['thr-alpha-1'].stalledSinceAt);
  assert.equal(expWdThr.lastProgressAt, registry.watchdogState[scopeKeyA].threads['thr-alpha-1'].lastProgressAt);
  assert.equal(expWdThr.stallReason, 'silent_process');
  assert.equal(expWdThr.pendingDelivery, true);
  assert.equal(exported.registry.inFlightAutoDecisions['inflight-fresh']?.token, 'tok-fresh');
  assert.equal('inflight-expired' in exported.registry.inFlightAutoDecisions, false);

  // Verify underlying SQLite relational columns directly match production schema fields
  const verifySqlDb = openRawDatabase(join(stateDir, DB_FILENAME), { readonly: true });
  try {
    const thrSql = verifySqlDb
      .prepare('SELECT model_switch_baseline_gen FROM threads WHERE thread_id = ?')
      .get('thr-alpha-1');
    assert.equal(Number(thrSql.model_switch_baseline_gen), -1);

    const lockSql = verifySqlDb
      .prepare("SELECT claim_token, state FROM in_flight_locks WHERE lock_kind = 'auto_decision' AND lock_key = ?")
      .get('inflight-fresh');
    assert.equal(lockSql.claim_token, 'tok-fresh');
    assert.equal(lockSql.state, 'sending');

    const wdSql = verifySqlDb
      .prepare('SELECT state, stalled, stalled_since_at, last_progress_at, stall_reason FROM watchdog_threads WHERE scope_key = ? AND thread_id = ?')
      .get(scopeKeyA, 'thr-alpha-1');
    assert.equal(wdSql.state, 'stalled');
    assert.equal(Number(wdSql.stalled), 1);
    assert.equal(wdSql.stalled_since_at, registry.watchdogState[scopeKeyA].threads['thr-alpha-1'].stalledSinceAt);
    assert.equal(wdSql.last_progress_at, registry.watchdogState[scopeKeyA].threads['thr-alpha-1'].lastProgressAt);
    assert.equal(wdSql.stall_reason, 'silent_process');
  } finally {
    verifySqlDb.close();
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(exported.externalCodexArchives.scopes[archiveScopeA])),
    archives.scopes[archiveScopeA],
  );

  // Verify loadRegistry() and readExternalCodexArchives() match exported snapshot
  const loadedReg = loadRegistry({ bypassCache: true });
  assert.equal(loadedReg.seq, 45);
  assert.equal(Object.keys(loadedReg.threads).length, 2);
  const loadedArchives = readExternalCodexArchives({ stateDir });
  assert.equal(
    loadedArchives.scopes[archiveScopeA].sessions['019a0000-2222-7000-8000-000000000201'].title,
    'External Codex Session 1',
  );

  // Subsequent ensureSqliteMigrated is 100% idempotent
  const secondRun = ensureSqliteMigrated(stateDir);
  assert.equal(secondRun.migrated, false);
  assert.ok(['cached', 'already_migrated'].includes(secondRun.status));
});

test('SQLite migration recovers orphan staging artifacts, reclaims dead-PID lock, rolls back failed staging cleanly, and coordinates 3 concurrent processes', async (t) => {
  const { root, geminiDir, appDataDir, stateDir } = makeIsolatedEnv(t, 'pt-sqlite-mig-rec-');
  buildRichLegacyFixture(stateDir, root);

  // Seed simulated crashed staging files and stale dead-PID lock
  writeFileSync(join(stateDir, `${SQLITE_STAGING_PREFIX}999999.dead`), 'corrupt-staging', 'utf8');
  writeFileSync(join(stateDir, `${SQLITE_STAGING_PREFIX}999999.dead-wal`), 'wal-bytes', 'utf8');
  writeFileSync(join(stateDir, `${SQLITE_ALT_STAGING_PREFIX}999999`), 'alt-staging', 'utf8');
  writeFileSync(
    join(stateDir, SQLITE_MIGRATION_LOCK_FILENAME),
    JSON.stringify({
      pid: 999999,
      token: 'dead-tok',
      acquiredAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    }),
    'utf8',
  );

  // 1. Simulated error during onBeforeRename leaves registry.json intact and cleans staging DB
  assert.throws(
    () =>
      ensureSqliteMigrated(stateDir, {
        onBeforeRename: () => {
          throw new Error('simulated_crash_before_rename');
        },
      }),
    /simulated_crash_before_rename/,
  );
  assert.equal(existsSync(join(stateDir, DB_FILENAME)), false);
  assert.equal(existsSync(join(stateDir, 'registry.json')), true);
  assert.match(getLastSqliteMigrationError(stateDir)?.message || '', /simulated_crash_before_rename/);
  const leftoverAfterAbort = readdirSync(stateDir).filter(
    (n) => n.startsWith(SQLITE_STAGING_PREFIX) || n.startsWith(SQLITE_ALT_STAGING_PREFIX),
  );
  assert.deepEqual(leftoverAfterAbort, []);

  // 2. Race 3 child processes opening stateDir concurrently -> ALL succeed atomically and clean stale lock/staging files!
  resetSqliteMigrationCache();
  const racerScript = `
    import { loadRegistry } from ${JSON.stringify(STORE_URL)};
    import { closeStoreDb } from ${JSON.stringify(DB_URL)};
    const reg = loadRegistry({ bypassCache: true });
    closeStoreDb();
    process.stdout.write(JSON.stringify({
      seq: reg.seq,
      threads: Object.keys(reg.threads || {}).length,
      tasks: Object.keys(reg.tasks || {}).length,
    }));
  `;
  const childEnv = buildTestChildEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    },
    { tempRoot: root },
  );

  const raceResults = await Promise.all(
    [0, 1, 2].map(() =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', racerScript], { env: childEnv }),
    ),
  );
  for (const res of raceResults) {
    assert.equal(res.stderr, '');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.seq, 45);
    assert.equal(parsed.threads, 2);
    assert.equal(parsed.tasks, 2);
  }
  assert.equal(existsSync(join(stateDir, DB_FILENAME)), true);
  assert.equal(existsSync(join(stateDir, SQLITE_MIGRATION_MARKER_FILENAME)), true);
  assert.equal(readdirSync(stateDir).some((n) => n.startsWith(SQLITE_STAGING_PREFIX)), false);
});

test('SQLite migration fails safe on corrupt registry.json (refuses overwrite), tolerates corrupt external-codex-archives.json, and blocks symlink escapes', (t) => {
  // Case A: Corrupt registry.json must remain intact and saveRegistry must fail rather than overwrite user data
  const envA = makeIsolatedEnv(t, 'pt-sqlite-corrupt-reg-');
  const brokenPayload = '{ "version": 1, "coordinators": BROKEN';
  writeFileSync(join(envA.stateDir, 'registry.json'), brokenPayload, 'utf8');

  assert.throws(() => ensureSqliteMigrated(envA.stateDir));
  assert.equal(existsSync(join(envA.stateDir, DB_FILENAME)), false);
  assert.equal(readFileSync(join(envA.stateDir, 'registry.json'), 'utf8'), brokenPayload);
  assert.ok((getLastSqliteMigrationError(envA.stateDir)?.message || '').length > 0);
  assert.equal(loadRegistry().seq, 0);
  assert.throws(() => saveRegistry({ version: 1, seq: 1, coordinators: {}, threads: {}, decisions: {} }));
  assert.equal(readFileSync(join(envA.stateDir, 'registry.json'), 'utf8'), brokenPayload);

  // Case B: Valid registry.json + corrupt external-codex-archives.json succeeds and retains .pre-sqlite.corrupt.bak
  const envB = makeIsolatedEnv(t, 'pt-sqlite-corrupt-arch-');
  writeFileSync(
    join(envB.stateDir, 'registry.json'),
    JSON.stringify({ version: 1, seq: 8, coordinators: {}, threads: {}, decisions: {} }),
    'utf8',
  );
  writeFileSync(join(envB.stateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME), '{broken-archives', 'utf8');
  const migB = ensureSqliteMigrated(envB.stateDir);
  assert.equal(migB.status, 'migrated');
  assert.equal(loadRegistry().seq, 8);
  assert.equal(
    readFileSync(join(envB.stateDir, `${EXTERNAL_CODEX_ARCHIVES_FILENAME}.pre-sqlite.corrupt.bak`), 'utf8'),
    '{broken-archives',
  );
  const archHeal = archiveExternalCodexSessionsInStore({
    scopeKey: '/repo-b',
    stateDir: envB.stateDir,
    entries: [{ sessionId: '019a0000-4444-7000-8000-000000000401', cwd: '/repo-b' }],
  });
  assert.equal(archHeal.archivedCount, 1);

  // Case C: Symlinked stateDir / legacy source / apt.db rejected fail-closed
  const envC = makeIsolatedEnv(t, 'pt-sqlite-sym-');
  const outsideTarget = join(envC.root, 'outside-secret.json');
  writeFileSync(outsideTarget, '{"version":1,"seq":999,"coordinators":{},"threads":{},"decisions":{}}', 'utf8');

  const symDir = join(envC.root, 'linked-state-dir');
  const realOutsideDir = join(envC.root, 'outside-real-dir');
  mkdirSync(realOutsideDir, { recursive: true });
  let dirSymOk = false;
  try {
    symlinkSync(realOutsideDir, symDir, process.platform === 'win32' ? 'junction' : 'dir');
    dirSymOk = true;
  } catch {
    dirSymOk = false;
  }
  if (dirSymOk) {
    assert.throws(() => openStoreDb(symDir), /Unsafe APT state directory/);
  }

  let fileSymOk = false;
  const regSymDir = join(envC.root, 'reg-sym-state');
  mkdirSync(regSymDir, { recursive: true });
  try {
    symlinkSync(outsideTarget, join(regSymDir, 'registry.json'), 'file');
    fileSymOk = true;
  } catch {
    fileSymOk = false;
  }
  if (fileSymOk) {
    assert.throws(() => ensureSqliteMigrated(regSymDir), /Unsafe registry\.json: symbolic link/);
    assert.equal(existsSync(join(regSymDir, DB_FILENAME)), false);
  }

  // Silence unused openRawDatabase check
  const checkDb = openRawDatabase(join(envB.stateDir, DB_FILENAME), { readonly: true });
  assert.ok(statSync(join(envB.stateDir, DB_FILENAME)).size > 0);
  checkDb.close();
});

test('P0-1 crash recovery: repairs 0-byte apt.db + corrupt target sidecars from legacy JSON, and finalizes post-cutover leftovers without overwriting newer apt.db writes', (t) => {
  // Scenario A: 0-byte uninitialized apt.db + bogus target-side -wal/-shm/-journal + full registry.json
  const envZero = makeIsolatedEnv(t, 'pt-sqlite-p0-zero-');
  const zeroDbPath = join(envZero.stateDir, DB_FILENAME);
  writeFileSync(zeroDbPath, '', 'utf8');
  writeFileSync(`${zeroDbPath}-wal`, 'CORRUPT_WAL_BYTES_MUST_BE_CLEARED', 'utf8');
  writeFileSync(`${zeroDbPath}-shm`, 'CORRUPT_SHM_BYTES_MUST_BE_CLEARED', 'utf8');
  writeFileSync(`${zeroDbPath}-journal`, 'CORRUPT_JOURNAL_BYTES_MUST_BE_CLEARED', 'utf8');

  const zeroLegacy = {
    version: 1,
    seq: 33,
    coordinators: {},
    threads: {
      'thr-zero-recover': {
        threadId: 'thr-zero-recover',
        workspaceKey: '/repo-zero',
        coordinatorId: 'coord-zero',
        title: 'Recovered from 0-byte DB crash',
        archived: false,
      },
    },
    decisions: {},
  };
  writeFileSync(join(envZero.stateDir, 'registry.json'), JSON.stringify(zeroLegacy, null, 2), 'utf8');

  // openStoreDb / loadRegistry MUST NOT initialize an empty DB over registry.json!
  const recoveredZero = loadRegistry({ bypassCache: true });
  assert.equal(recoveredZero.seq, 33);
  assert.equal(recoveredZero.threads['thr-zero-recover']?.title, 'Recovered from 0-byte DB crash');
  assert.equal(existsSync(join(envZero.stateDir, 'registry.json')), false);
  assert.equal(existsSync(join(envZero.stateDir, `registry.json${LEGACY_PRE_SQLITE_BAK_SUFFIX}`)), true);
  assert.ok(readSqliteMigrationMarker(envZero.stateDir));

  const verifyZeroDb = openRawDatabase(zeroDbPath, { readonly: true });
  try {
    assert.equal(verifyZeroDb.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally {
    verifyZeroDb.close();
  }

  // Scenario B: Cross-step crash AFTER cutover rename (ready apt.db already holds newer writes,
  // while leftover registry.json, external-codex-archives.json, registry.json.lock exist & .sqlite-migrated.json is missing)
  const envPartial = makeIsolatedEnv(t, 'pt-sqlite-p0-postcutover-');
  const partialDbPath = join(envPartial.stateDir, DB_FILENAME);
  const seedReadyDb = openRawDatabase(partialDbPath);
  try {
    runInWriteTransaction(seedReadyDb, (txDb) => {
      writeRegistrySnapshotToDb(txDb, {
        version: 1,
        seq: 120,
        coordinators: {},
        threads: {
          'thr-post-cutover': {
            threadId: 'thr-post-cutover',
            workspaceKey: '/repo-partial',
            coordinatorId: 'coord-partial',
            title: 'New write written AFTER DB cutover',
            archived: false,
          },
        },
        decisions: {},
      });
      txDb
        .prepare(
          'INSERT OR REPLACE INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)',
        )
        .run(CURRENT_SCHEMA_VERSION, new Date().toISOString(), 'Ready post-cutover DB');
    });
  } finally {
    seedReadyDb.close();
  }

  // Plant leftover legacy files & lock (lower stale seq=10 must NEVER overwrite newer apt.db seq=120!)
  writeFileSync(
    join(envPartial.stateDir, 'registry.json'),
    JSON.stringify({
      version: 1,
      seq: 10,
      coordinators: {},
      threads: {
        'thr-stale-json': {
          threadId: 'thr-stale-json',
          workspaceKey: '/repo-partial',
          coordinatorId: 'coord-partial',
          title: 'Stale JSON must not overwrite apt.db',
          archived: false,
        },
      },
      decisions: {},
    }),
    'utf8',
  );
  writeFileSync(
    join(envPartial.stateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME),
    JSON.stringify({ version: 1, scopes: {} }),
    'utf8',
  );
  writeFileSync(join(envPartial.stateDir, 'registry.json.lock'), 'leftover-lock', 'utf8');

  // Invoke openStoreDb() -> delegates to finalizePostCutoverMigration()
  openStoreDb(envPartial.stateDir);
  const afterFinalize = loadRegistry({ bypassCache: true });
  assert.equal(afterFinalize.seq, 120, 'Post-cutover finalization MUST preserve newer apt.db data');
  assert.equal(afterFinalize.threads['thr-post-cutover']?.title, 'New write written AFTER DB cutover');
  assert.equal('thr-stale-json' in afterFinalize.threads, false);

  // Leftover JSONs safely moved to *.pre-sqlite.bak, lock cleaned, marker written
  assert.equal(existsSync(join(envPartial.stateDir, 'registry.json')), false);
  assert.equal(existsSync(join(envPartial.stateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME)), false);
  assert.equal(existsSync(join(envPartial.stateDir, 'registry.json.lock')), false);
  assert.equal(existsSync(join(envPartial.stateDir, `registry.json${LEGACY_PRE_SQLITE_BAK_SUFFIX}`)), true);
  assert.equal(
    existsSync(join(envPartial.stateDir, `${EXTERNAL_CODEX_ARCHIVES_FILENAME}${LEGACY_PRE_SQLITE_BAK_SUFFIX}`)),
    true,
  );
  const finalizedMarker = readSqliteMigrationMarker(envPartial.stateDir);
  assert.ok(finalizedMarker);
  assert.equal(finalizedMarker.finalizedPostCutover, true);
  assert.equal(finalizedMarker.counts.threads, 1);
});

test('[P2-2] sqlite-migration prunes >7d unlinked task tombstones, converges stale thread.taskId conflicts, and writeRegistrySnapshotToDb guards unlinked/cross-scope links', (t) => {
  const env = makeIsolatedEnv(t, 'pt-sqlite-mig-links-');
  const scopeA = normalizeKey(join(env.root, 'repo-links-a'));
  const scopeB = normalizeKey(join(env.root, 'repo-links-b'));
  const eightDaysAgoIso = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const oneHourAgoIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const ts08 = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
  const ts09 = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const ts10 = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
  const ts11 = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const ts12 = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const ts13 = new Date(Date.now() - 90 * 60 * 1000).toISOString();

  const legacyReg = {
    version: 1,
    seq: 4,
    decisionSeq: 0,
    projectSeqs: { [scopeA]: 3, [scopeB]: 1 },
    taskSeqs: { [scopeA]: 2 },
    coordinators: {
      [scopeA]: { key: scopeA, conversationId: 'coord-links-a', workspacePath: scopeA, repoRoot: scopeA },
      [scopeB]: { key: scopeB, conversationId: 'coord-links-b', workspacePath: scopeB, repoRoot: scopeB },
    },
    threads: {
      'thr-keep': {
        threadId: 'thr-keep',
        projectSeq: 1,
        localId: 'thr-001',
        workspaceKey: scopeA,
        coordinatorId: 'coord-links-a',
        taskId: 'pt-mig-tsk-001',
        taskLinkUpdatedAt: ts10,
        title: 'Kept linked thread',
        archived: false,
      },
      'thr-stale-unlinked': {
        threadId: 'thr-stale-unlinked',
        projectSeq: 2,
        localId: 'thr-002',
        workspaceKey: scopeA,
        coordinatorId: 'coord-links-a',
        taskId: 'pt-mig-tsk-001',
        taskLinkUpdatedAt: ts09,
        title: 'Stale thread pointer vs newer task unlink tombstone',
        archived: false,
      },
      'thr-rebind': {
        threadId: 'thr-rebind',
        projectSeq: 3,
        localId: 'thr-003',
        workspaceKey: scopeA,
        coordinatorId: 'coord-links-a',
        taskId: 'pt-mig-tsk-002',
        taskLinkUpdatedAt: ts12,
        title: 'Thread moved to task 2 cleanly',
        archived: false,
      },
      'thr-cross-scope': {
        threadId: 'thr-cross-scope',
        projectSeq: 1,
        localId: 'thr-001',
        workspaceKey: scopeB,
        coordinatorId: 'coord-links-b',
        taskId: 'pt-mig-tsk-001',
        taskLinkUpdatedAt: ts13,
        title: 'Cross-scope thread must never attach to scopeA task',
        archived: false,
      },
    },
    tasks: {
      'pt-mig-tsk-001': {
        taskKey: 'pt-mig-tsk-001',
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: scopeA,
        coordinatorId: 'coord-links-a',
        title: 'Task 1',
        status: 'active',
        threadIds: ['thr-keep', 'thr-rebind'],
        threadLinks: {
          'thr-keep': { state: 'linked', updatedAt: ts10 },
          'thr-rebind': { state: 'linked', updatedAt: ts10 },
          'thr-stale-unlinked': { state: 'unlinked', updatedAt: ts12 },
          'thr-expired-tombstone': { state: 'unlinked', updatedAt: eightDaysAgoIso },
          'thr-recent-tombstone': { state: 'unlinked', updatedAt: oneHourAgoIso },
        },
        createdAt: ts08,
        updatedAt: ts12,
        statusUpdatedAt: ts08,
      },
      'pt-mig-tsk-002': {
        taskKey: 'pt-mig-tsk-002',
        id: 'tsk-002',
        localId: 'tsk-002',
        projectSeq: 2,
        workspaceKey: scopeA,
        coordinatorId: 'coord-links-a',
        title: 'Task 2',
        status: 'active',
        threadIds: ['thr-rebind'],
        threadLinks: {
          'thr-rebind': { state: 'linked', updatedAt: ts12 },
        },
        createdAt: ts11,
        updatedAt: ts12,
        statusUpdatedAt: ts11,
      },
    },
    decisions: {},
  };

  writeFileSync(join(env.stateDir, 'registry.json'), JSON.stringify(legacyReg, null, 2), 'utf8');
  const migratedReg = loadRegistry({ bypassCache: true });

  // >7d tombstone pruned; <7d tombstone retained
  assert.equal(migratedReg.tasks['pt-mig-tsk-001'].threadLinks['thr-expired-tombstone'], undefined);
  assert.equal(migratedReg.tasks['pt-mig-tsk-001'].threadLinks['thr-recent-tombstone']?.state, 'unlinked');

  // Bidirectional conflict convergence: thr-stale-unlinked cleared; thr-rebind owned exclusively by tsk-002
  assert.equal(migratedReg.threads['thr-stale-unlinked'].taskId, '');
  assert.equal(migratedReg.threads['thr-rebind'].taskId, 'pt-mig-tsk-002');
  assert.deepEqual(migratedReg.tasks['pt-mig-tsk-001'].threadIds, ['thr-keep']);
  assert.equal(migratedReg.tasks['pt-mig-tsk-001'].threadLinks['thr-rebind']?.state, 'unlinked');
  assert.deepEqual(migratedReg.tasks['pt-mig-tsk-002'].threadIds, ['thr-rebind']);

  // Direct writeRegistrySnapshotToDb guard: unlinked threadLink & cross-scope thread.taskId never resurrect task_thread_links
  const db = openStoreDb(env.stateDir);
  writeRegistrySnapshotToDb(db, {
    ...migratedReg,
    threads: {
      ...migratedReg.threads,
      'thr-stale-unlinked': {
        ...migratedReg.threads['thr-stale-unlinked'],
        taskId: 'pt-mig-tsk-001',
      },
    },
    tasks: {
      ...migratedReg.tasks,
      'pt-mig-tsk-001': {
        ...migratedReg.tasks['pt-mig-tsk-001'],
        threadIds: ['thr-keep'],
        threadLinks: {
          ...migratedReg.tasks['pt-mig-tsk-001'].threadLinks,
          'thr-stale-unlinked': { state: 'unlinked', updatedAt: oneHourAgoIso },
        },
      },
    },
  });
  const sqlLinks = db.prepare('SELECT thread_id, task_key FROM task_thread_links').all();
  assert.equal(sqlLinks.some((r) => r.thread_id === 'thr-stale-unlinked'), false);
  assert.equal(sqlLinks.some((r) => r.thread_id === 'thr-cross-scope'), false);
});
