import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

// Import watchdog FIRST to also verify circular-safe ESM initialization order with store.mjs
import {
  WATCHDOG_DEFAULTS,
  WATCHDOG_LIMITS,
  buildBatchStallAlertMessage,
  buildStallAlertMessage,
  consumePendingWatchdogAlertsForPreInvocation,
  createWatchdogScheduler,
  evaluateThreadWatchdogState,
  getThreadWatchdogSummary,
  getWatchdogStatus,
  normalizeWatchdogConfig,
  patrolProjectScope,
  resolveEffectiveWatchdogConfig,
  snoozeWatchdogThread,
  triggerWatchdogPatrol,
} from '../lib/watchdog.mjs';
import {
  archiveThread,
  buildBoardDecisions,
  buildFallbackEffectiveSettings,
  dismissDecision,
  getEffectiveSettings,
  loadRegistry,
  loadSettings,
  mutateRegistry,
  normalizeKey,
  rebindCoordinator,
  saveRegistry,
  saveSettings,
  saveSettingsWithFastResponse,
  syncThreads,
} from '../lib/store.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import { resetCodexEventsCache } from '../lib/engines/codex-events.mjs';

function createTempEnv(t, prefix = 'pt-wd-') {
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
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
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

function makeTranscript(appDataDir, convId, lines, mtimeMs = null) {
  const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript.jsonl');
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs)) {
    const dt = new Date(mtimeMs);
    utimesSync(file, dt, dt);
  }
  return file;
}

function seedProject(reg, { repoPath, coordConvId, projectId = '', retiredCoordinatorIds = [] }) {
  const wk = normalizeKey(repoPath);
  reg.coordinators[wk] = {
    key: wk,
    conversationId: coordConvId,
    workspacePath: repoPath,
    repoRoot: repoPath,
    projectId,
    title: `[Coordinator] ${repoPath.split(/[\\/]/).pop()}`,
    directiveVersion: 16,
    rebindSeq: retiredCoordinatorIds.length,
    ...(retiredCoordinatorIds.length ? { retiredCoordinatorIds } : {}),
  };
  return wk;
}

test('Issue #6: Watchdog config normalization clamps bounds, preserves global defaults + per-project overrides, and isolates section resets', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-wd-cfg-');
  const repoA = join(tempRoot, 'proj-a');
  mkdirSync(repoA, { recursive: true });
  const wkA = normalizeKey(repoA);

  // 1. Out-of-bounds clamping & relational invariants (bgTask >= stall, escalated >= cooldown)
  const clampedLow = normalizeWatchdogConfig({
    enabled: 'false',
    patrolIntervalSec: 1,
    stallThresholdMin: 30,
    bgTaskThresholdMin: 5,
    mismatchGraceMin: 0,
    startupGraceSec: 1,
    cooldownMin: 40,
    escalatedCooldownMin: 10,
    defaultSnoozeMin: 1,
  });
  assert.equal(clampedLow.enabled, false);
  assert.equal(clampedLow.patrolIntervalSec, WATCHDOG_LIMITS.patrolIntervalSec.min);
  assert.equal(clampedLow.stallThresholdMin, 30);
  assert.equal(clampedLow.bgTaskThresholdMin, 30, 'bgTaskThresholdMin must be >= stallThresholdMin');
  assert.equal(clampedLow.mismatchGraceMin, WATCHDOG_LIMITS.mismatchGraceMin.min);
  assert.equal(clampedLow.startupGraceSec, WATCHDOG_LIMITS.startupGraceSec.min);
  assert.equal(clampedLow.cooldownMin, 40);
  assert.equal(clampedLow.escalatedCooldownMin, 40, 'escalatedCooldownMin must be >= cooldownMin');
  assert.equal(clampedLow.defaultSnoozeMin, WATCHDOG_LIMITS.defaultSnoozeMin.min);

  const clampedHigh = normalizeWatchdogConfig({
    patrolIntervalSec: 9999,
    stallThresholdMin: 999,
    bgTaskThresholdMin: 999,
    mismatchGraceMin: 999,
    cooldownMin: 999,
    escalatedCooldownMin: 999,
  });
  assert.equal(clampedHigh.patrolIntervalSec, WATCHDOG_LIMITS.patrolIntervalSec.max);
  assert.equal(clampedHigh.stallThresholdMin, WATCHDOG_LIMITS.stallThresholdMin.max);
  assert.equal(clampedHigh.bgTaskThresholdMin, WATCHDOG_LIMITS.bgTaskThresholdMin.max);
  assert.equal(clampedHigh.mismatchGraceMin, WATCHDOG_LIMITS.mismatchGraceMin.max);
  assert.equal(clampedHigh.cooldownMin, WATCHDOG_LIMITS.cooldownMin.max);
  assert.equal(clampedHigh.escalatedCooldownMin, WATCHDOG_LIMITS.escalatedCooldownMin.max);

  // 2. Global + per-project persistence without interfering with model overrides
  saveSettings({
    scope: 'global',
    section: 'watchdog',
    watchdog: { enabled: true, patrolIntervalSec: 25, stallThresholdMin: 8 },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    worktreeModel: 'gemini-4-neon-xhigh',
  });
  saveSettings({
    scope: 'project',
    section: 'watchdog',
    workspaceKey: wkA,
    watchdog: { enabled: false, stallThresholdMin: 15 },
  });

  const saved = loadSettings();
  assert.equal(saved.watchdog.patrolIntervalSec, 25);
  assert.equal(saved.watchdog.stallThresholdMin, 8);
  assert.equal(saved.projects[wkA].worktreeModel, 'gemini-4-neon-xhigh');
  assert.equal(saved.projects[wkA].watchdog.enabled, false);
  assert.equal(saved.projects[wkA].watchdog.stallThresholdMin, 15);
  assert.equal(saved.projects[wkA].watchdog.patrolIntervalSec, undefined);

  const effA = resolveEffectiveWatchdogConfig(saved, wkA, repoA);
  assert.equal(effA.source, 'project');
  assert.equal(effA.hasProjectOverride, true);
  assert.equal(effA.enabled, false);
  assert.equal(effA.stallThresholdMin, 15);
  assert.equal(effA.patrolIntervalSec, 25, 'non-overridden field inherits global');

  // 3. Resetting watchdog section preserves model override; resetting models preserves watchdog
  saveSettings({ scope: 'project', section: 'watchdog', workspaceKey: wkA, reset: true });
  let afterResetWd = loadSettings();
  assert.equal(afterResetWd.projects[wkA].worktreeModel, 'gemini-4-neon-xhigh');
  assert.equal(afterResetWd.projects[wkA].watchdog, undefined);

  // Fast response endpoint supports watchdog section cleanly
  const fastRes = await saveSettingsWithFastResponse({
    scope: 'project',
    section: 'watchdog',
    workspaceKey: wkA,
    watchdog: { stallThresholdMin: 12, cooldownMin: 6 },
  });
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.effective.watchdog.stallThresholdMin, 12);
  assert.equal(fastRes.effective.watchdog.cooldownMin, 6);
  assert.equal(fastRes.effective.watchdog.hasProjectOverride, true);

  // Clearing models leaves watchdog project entry intact; clearing watchdog afterwards removes empty project entry
  saveSettings({ scope: 'project', section: 'models', workspaceKey: wkA, reset: true });
  assert.ok(loadSettings().projects[wkA]?.watchdog);
  saveSettings({ scope: 'project', section: 'watchdog', workspaceKey: wkA, reset: true });
  assert.equal(loadSettings().projects[wkA], undefined);

  // Effective & fallback effective settings expose watchdog cleanly
  const fallbackEff = buildFallbackEffectiveSettings(loadSettings(), { scopeKey: wkA });
  assert.equal(fallbackEff.watchdog.patrolIntervalSec, 25);
  const fullEff = await getEffectiveSettings({ workspaceKey: wkA, fast: true, skipScopeResolve: true });
  assert.equal(fullEff.watchdog.stallThresholdMin, 8);
});

test('Issue #6: Zero-overhead skip on unbound / idle-only / disabled projects and zero false positives for grace period, progress, and long bg tasks', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-wd-zero-fp-');
  const repoA = join(tempRoot, 'proj-a');
  mkdirSync(repoA, { recursive: true });
  // Anchor relative to Date.now() so real peekLiveActivity() 45m bg-task TTL matches wall clock
  const baseMs = Date.now();

  let lsCalls = 0;
  let alertCalls = 0;
  const mockDeps = (nowRef, convStates = {}) => ({
    now: () => nowRef.ms,
    getConversation: async (convId) => {
      lsCalls++;
      return { conversation: { id: convId, state: convStates[convId] || { runState: 'RUN_STATE_IDLE' } } };
    },
    invokeAgentApiSend: async () => {
      alertCalls++;
      return { queued: true };
    },
  });

  // 1. Unbound scope -> skipped with zero RPCs
  const wkA = normalizeKey(repoA);
  const nowRef = { ms: baseMs };
  const unboundRes = await patrolProjectScope(wkA, { deps: mockDeps(nowRef) });
  assert.equal(unboundRes.skipped, true);
  assert.equal(unboundRes.reason, 'no_coordinator');
  assert.equal(lsCalls, 0);
  assert.equal(alertCalls, 0);

  // 2. Bound scope with ONLY IDLE + archived threads -> zero RPCs
  const reg = loadRegistry();
  seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-a' });
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    conversationId: 'conv-thr-001',
    coordinatorId: 'conv-coord-a',
    workspaceKey: wkA,
    title: 'Completed task',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    lastSummary: 'All done',
    archived: false,
    createdAt: new Date(baseMs - 3600_000).toISOString(),
    updatedAt: new Date(baseMs - 1800_000).toISOString(),
  };
  reg.threads['thr-002'] = {
    threadId: 'thr-002',
    conversationId: 'conv-thr-002',
    coordinatorId: 'conv-coord-a',
    workspaceKey: wkA,
    title: 'Archived running ghost',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: true,
    createdAt: new Date(baseMs - 3600_000).toISOString(),
    updatedAt: new Date(baseMs - 3600_000).toISOString(),
  };
  saveRegistry(reg);

  const idleOnlyRes = await patrolProjectScope(wkA, { deps: mockDeps(nowRef) });
  assert.equal(idleOnlyRes.skipped, true);
  assert.equal(idleOnlyRes.reason, 'no_active_threads');
  assert.equal(lsCalls, 0);
  assert.equal(alertCalls, 0);

  // 3. Startup grace period (created 40s ago < 90s grace) -> zero false positive
  const freshThread = {
    threadId: 'thr-003',
    conversationId: 'conv-thr-003',
    coordinatorId: 'conv-coord-a',
    workspaceKey: wkA,
    title: 'Just started',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(baseMs - 40_000).toISOString(),
    updatedAt: new Date(baseMs - 40_000).toISOString(),
  };
  const graceEval = evaluateThreadWatchdogState({
    thread: freshThread,
    signals: {
      runState: 'RUN_STATE_RUNNING',
      bucket: 'working',
      toolStepCount: 0,
      liveHasPendingBgTask: false,
      transcriptStat: { exists: false, size: 0, mtimeMs: 0 },
    },
    config: { ...WATCHDOG_DEFAULTS, stallThresholdMin: 2, startupGraceSec: 90 },
    nowMs: baseMs,
  });
  assert.equal(graceEval.stalled, false);
  assert.equal(graceEval.skipReason, 'startup_grace');

  // 4. Verified long-running background task (12m elapsed, stallThreshold=10m, bgTaskThreshold=20m) -> EXEMPT!
  makeTranscript(
    appDataDir,
    'conv-thr-bg',
    [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Run full test suite</USER_REQUEST>', created_at: new Date(baseMs - 13 * 60_000).toISOString() },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Unit tests' } }],
        created_at: new Date(baseMs - 12 * 60_000).toISOString(),
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: conv-thr-bg/task-1',
        created_at: new Date(baseMs - 12 * 60_000).toISOString(),
      },
    ],
    baseMs - 12 * 60_000,
  );

  mutateRegistry((r) => {
    r.threads['thr-bg'] = {
      threadId: 'thr-bg',
      conversationId: 'conv-thr-bg',
      coordinatorId: 'conv-coord-a',
      workspaceKey: wkA,
      title: 'Long build task',
      runState: 'RUN_STATE_IDLE',
      hasPendingBgTask: true,
      bucket: 'working',
      archived: false,
      createdAt: new Date(baseMs - 13 * 60_000).toISOString(),
      updatedAt: new Date(baseMs - 12 * 60_000).toISOString(),
    };
  });

  const bgExemptRes = await patrolProjectScope(wkA, {
    deps: mockDeps(nowRef, {
      'conv-thr-bg': { runState: 'RUN_STATE_IDLE', updateTime: new Date(baseMs - 12 * 60_000).toISOString() },
      'conv-coord-a': { runState: 'RUN_STATE_IDLE' },
    }),
  });
  assert.equal(bgExemptRes.stalledCount, 0, 'Verified bg task at 12m must NOT trigger 10m stall or 2m mismatch');
  assert.equal(alertCalls, 0);

  // Advance to 21m with zero bg task progress -> NOW triggers no_progress_bg_task!
  nowRef.ms = baseMs + 9 * 60_000;
  const bgStalledRes = await patrolProjectScope(wkA, {
    deps: mockDeps(nowRef, {
      'conv-thr-bg': { runState: 'RUN_STATE_IDLE', updateTime: new Date(baseMs - 12 * 60_000).toISOString() },
      'conv-coord-a': { runState: 'RUN_STATE_IDLE' },
    }),
  });
  assert.equal(bgStalledRes.stalledCount, 1);
  assert.equal(bgStalledRes.alertedCount, 1);
  assert.equal(bgStalledRes.results[0].stallReason, 'no_progress_bg_task');
  assert.equal(alertCalls, 1);

  // 5. Disabled per-project watchdog skips automatic patrol with zero RPCs
  saveSettings({ scope: 'project', section: 'watchdog', workspaceKey: wkA, watchdog: { enabled: false } });
  const beforeLs = lsCalls;
  const disabledRes = await patrolProjectScope(wkA, { deps: mockDeps(nowRef) });
  assert.equal(disabledRes.skipped, true);
  assert.equal(disabledRes.reason, 'disabled');
  assert.equal(lsCalls, beforeLs);
});

test('Issue #6: Real stall triggers alert, respects stepped cooldown (10m -> 30m), auto-resets on progress/recovery, and prevents tombstone resurrection', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-wd-lifecycle-');
  const repoA = join(tempRoot, 'proj-life');
  mkdirSync(repoA, { recursive: true });
  const wkA = normalizeKey(repoA);
  const t0 = Date.parse('2026-11-28T11:00:00.000Z');
  const nowRef = { ms: t0 };

  const reg = loadRegistry();
  seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-life' });
  reg.threads['thr-stuck'] = {
    threadId: 'thr-stuck',
    projectSeq: 1,
    localId: '#1',
    conversationId: 'conv-thr-stuck',
    coordinatorId: 'conv-coord-life',
    workspaceKey: wkA,
    title: 'Fix database migration',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 15 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 12 * 60_000).toISOString(),
  };
  saveRegistry(reg);

  const txLines = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Fix migration</USER_REQUEST>', created_at: new Date(t0 - 15 * 60_000).toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/a.sql' } }], created_at: new Date(t0 - 12 * 60_000).toISOString() },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'SELECT 1;', created_at: new Date(t0 - 12 * 60_000).toISOString() },
  ];
  makeTranscript(appDataDir, 'conv-thr-stuck', txLines, t0 - 12 * 60_000);

  const sentAlerts = [];
  const makeDeps = (threadRunState = 'RUN_STATE_RUNNING', threadUpdatedMs = t0 - 12 * 60_000) => ({
    now: () => nowRef.ms,
    getConversation: async (cid) => ({
      conversation: {
        id: cid,
        state:
          cid === 'conv-coord-life'
            ? { runState: 'RUN_STATE_IDLE' }
            : { runState: threadRunState, updateTime: new Date(threadUpdatedMs).toISOString() },
      },
    }),
    invokeAgentApiSend: async (args) => {
      sentAlerts.push({ ...args, at: nowRef.ms });
      return { queued: true };
    },
  });

  // 1. First patrol at 12m idle -> triggers alert #1 + surfaces board watchdog & Pending Decisions card
  const r1 = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(r1.stalledCount, 1);
  assert.equal(r1.alertedCount, 1);
  assert.equal(r1.results[0].stallReason, 'no_progress_running');
  assert.equal(sentAlerts.length, 1);
  assert.equal(sentAlerts[0].conversationId, 'conv-coord-life');
  assert.match(sentAlerts[0].message, /\[THREAD_STALL_ALERT\]/);
  assert.match(sentAlerts[0].message, /thr-stuck/);

  const wdSum1 = getThreadWatchdogSummary(loadRegistry(), wkA, 'thr-stuck', nowRef.ms);
  assert.equal(wdSum1.stalled, true);
  assert.equal(wdSum1.alertCount, 1);

  const decisions1 = buildBoardDecisions({ workspaceKey: wkA });
  const stallDec = decisions1.find((d) => d.autoKind === 'watchdog_stalled' && d.threadId === 'thr-stuck');
  assert.ok(stallDec, 'Stalled thread must automatically surface in Pending Decisions');

  // 2. Patrol 5m later (within 10m cooldown) -> ZERO duplicate alerts
  nowRef.ms = t0 + 5 * 60_000;
  const r2 = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(r2.stalledCount, 1);
  assert.equal(r2.alertedCount, 0, 'Must suppress duplicate alert during 10m cooldown');
  assert.equal(sentAlerts.length, 1);

  // 3. Patrol at +11m (past 10m cooldown) -> sends alert #2 & enters 30m escalated cooldown
  nowRef.ms = t0 + 11 * 60_000;
  const r3 = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(r3.alertedCount, 1, 'Must send escalated alert #2 after 10m cooldown');
  assert.equal(sentAlerts.length, 2);

  // 4. Patrol at +30m (19m after alert #2 < 30m escalated cooldown) -> suppressed!
  nowRef.ms = t0 + 30 * 60_000;
  const r4 = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(r4.alertedCount, 0, 'Must suppress duplicate alert during 30m escalated cooldown');
  assert.equal(sentAlerts.length, 2);

  // 5. Patrol at +42m (31m after alert #2 >= 30m escalated cooldown) -> sends alert #3!
  nowRef.ms = t0 + 42 * 60_000;
  const r5 = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(r5.alertedCount, 1);
  assert.equal(sentAlerts.length, 3);

  // 6. Thread makes forward progress (new step + transcript growth) -> auto-resets stall & alertCount!
  nowRef.ms = t0 + 43 * 60_000;
  txLines.push(
    { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: '/a.sql' } }], created_at: new Date(nowRef.ms).toISOString() },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Updated migration', created_at: new Date(nowRef.ms).toISOString() },
  );
  makeTranscript(appDataDir, 'conv-thr-stuck', txLines, nowRef.ms);
  const rRecover = await patrolProjectScope(wkA, {
    deps: makeDeps('RUN_STATE_RUNNING', nowRef.ms),
  });
  assert.equal(rRecover.stalledCount, 0);
  assert.equal(rRecover.recoveredCount, 1);
  assert.equal(getThreadWatchdogSummary(loadRegistry(), wkA, 'thr-stuck', nowRef.ms), null);
  const decisionsAfter = buildBoardDecisions({ workspaceKey: wkA });
  assert.equal(
    decisionsAfter.some((d) => d.autoKind === 'watchdog_stalled' && d.threadId === 'thr-stuck'),
    false,
    'Auto stall decision card must clear once thread recovers',
  );

  // 7. SQLite cleared state invariant: once archived, cleared state stays cleared and patrol never resurrects stalled
  await archiveThread('thr-stuck', { removeWorktree: false });
  nowRef.ms += 5 * 60_000;
  const rAfterArchive = await patrolProjectScope(wkA, {
    deps: makeDeps('RUN_STATE_IDLE', nowRef.ms),
  });
  assert.equal(rAfterArchive.stalledCount, 0);
  const afterArchiveWd = loadRegistry({ bypassCache: true }).watchdogState[wkA]?.threads?.['thr-stuck'];
  assert.equal(afterArchiveWd?.state, 'cleared');
  assert.equal(afterArchiveWd?.stalled, false);
});

test('Issue #6: State mismatch (IDLE + working without bg task) and silent exit detection work cleanly', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-wd-mismatch-');
  const repoA = join(tempRoot, 'proj-mis');
  mkdirSync(repoA, { recursive: true });
  const wkA = normalizeKey(repoA);
  const t0 = Date.parse('2026-11-28T12:00:00.000Z');
  const nowRef = { ms: t0 };

  const reg = loadRegistry();
  seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-mis' });
  reg.threads['thr-mis'] = {
    threadId: 'thr-mis',
    conversationId: 'conv-thr-mis',
    coordinatorId: 'conv-coord-mis',
    workspaceKey: wkA,
    title: 'Mismatch zombie thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'working',
    hasPendingBgTask: false,
    archived: false,
    createdAt: new Date(t0 - 10 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 4 * 60_000).toISOString(),
  };
  saveRegistry(reg);

  const sent = [];
  const res = await patrolProjectScope(wkA, {
    deps: {
      now: () => nowRef.ms,
      getConversation: async (cid) => ({
        conversation: { id: cid, state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(t0 - 4 * 60_000).toISOString() } },
      }),
      invokeAgentApiSend: async (args) => {
        sent.push(args);
        return { queued: true };
      },
    },
  });
  assert.equal(res.stalledCount, 1);
  assert.equal(res.alertedCount, 1);
  assert.equal(res.results[0].stallReason, 'state_mismatch_idle_working');
  assert.equal(sent.length, 1);

  // Silent exit: previously watching RUNNING thread drops to IDLE with no summary/callback past 2m grace
  const silentEval = evaluateThreadWatchdogState({
    thread: {
      threadId: 'thr-silent',
      conversationId: 'conv-thr-silent',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
      lastSummary: '',
      createdAt: new Date(t0 - 10 * 60_000).toISOString(),
      updatedAt: new Date(t0 - 4 * 60_000).toISOString(),
    },
    signals: {
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      toolStepCount: 2,
      liveHasPendingBgTask: false,
      storedHasPendingBgTask: false,
      transcriptStat: { exists: true, size: 500, mtimeMs: t0 - 4 * 60_000 },
      completion: { stepIndex: -1, cardSummary: '', fullReport: '', waitingOnBackgroundTask: false },
    },
    prevEntry: {
      state: 'watching',
      lastProgressAt: new Date(t0 - 4 * 60_000).toISOString(),
      lastObservedStepCount: 2,
      lastObservedTranscriptSize: 500,
      lastObservedTranscriptMtimeMs: t0 - 4 * 60_000,
      mismatchSinceAt: new Date(t0 - 3 * 60_000).toISOString(),
    },
    config: WATCHDOG_DEFAULTS,
    nowMs: t0,
  });
  assert.equal(silentEval.stalled, true);
  assert.equal(silentEval.entry.stallReason, 'silent_exit_no_summary');
});

test('Issue #6: Coordinator RUN_STATE_RUNNING deferral never interrupts active turn; delivers on IDLE or via PreInvocation without duplicate', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-wd-defer-');
  const repoA = join(tempRoot, 'proj-defer');
  mkdirSync(repoA, { recursive: true });
  const wkA = normalizeKey(repoA);
  const t0 = Date.parse('2026-11-28T13:00:00.000Z');
  const nowRef = { ms: t0 };

  const reg = loadRegistry();
  seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-busy' });
  reg.threads['thr-d1'] = {
    threadId: 'thr-d1',
    conversationId: 'conv-thr-d1',
    coordinatorId: 'conv-coord-busy',
    workspaceKey: wkA,
    title: 'Stuck while coordinator busy',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 15 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 12 * 60_000).toISOString(),
  };
  saveRegistry(reg);
  makeTranscript(
    appDataDir,
    'conv-thr-d1',
    [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Work</USER_REQUEST>' }],
    t0 - 12 * 60_000,
  );

  let coordState = 'RUN_STATE_RUNNING';
  const sent = [];
  const deps = {
    now: () => nowRef.ms,
    getConversation: async (cid) => ({
      conversation: {
        id: cid,
        state:
          cid === 'conv-coord-busy'
            ? { runState: coordState }
            : { runState: 'RUN_STATE_RUNNING', updateTime: new Date(t0 - 12 * 60_000).toISOString() },
      },
    }),
    invokeAgentApiSend: async (args) => {
      sent.push(args);
      return { queued: true };
    },
  };

  // 1. Coordinator is RUNNING -> ZERO send calls, immediate stalled + pendingDelivery=true on board
  const rBusy = await patrolProjectScope(wkA, { deps });
  assert.equal(rBusy.stalledCount, 1);
  assert.equal(rBusy.alertedCount, 0);
  assert.equal(rBusy.deferredCount, 1);
  assert.equal(rBusy.results[0].reason, 'coordinator_running');
  assert.equal(sent.length, 0, 'Must NEVER interrupt Coordinator while RUN_STATE_RUNNING');

  const wdDeferred = getThreadWatchdogSummary(loadRegistry(), wkA, 'thr-d1', nowRef.ms);
  assert.equal(wdDeferred.stalled, true);
  assert.equal(wdDeferred.pendingDelivery, true);
  assert.equal(wdDeferred.pendingDeliveryReason, 'coordinator_running');

  // 2. Path A: Coordinator turns IDLE -> next patrol immediately delivers queued alert
  coordState = 'RUN_STATE_IDLE';
  nowRef.ms = t0 + 30_000;
  const rIdle = await patrolProjectScope(wkA, { deps });
  assert.equal(rIdle.alertedCount, 1);
  assert.equal(rIdle.deferredCount, 0);
  assert.equal(sent.length, 1);
  assert.equal(getThreadWatchdogSummary(loadRegistry(), wkA, 'thr-d1', nowRef.ms).pendingDelivery, false);

  // 3. Path B: Deferral consumed via PreInvocation hook injection without double-send on subsequent patrol
  nowRef.ms = t0 + 12 * 60_000; // past 10m cooldown -> eligible for alert #2
  coordState = 'RUN_STATE_RUNNING';
  const rBusy2 = await patrolProjectScope(wkA, { deps });
  assert.equal(rBusy2.deferredCount, 1);
  assert.equal(sent.length, 1);

  const coordObj = loadRegistry().coordinators[wkA];
  const injected = consumePendingWatchdogAlertsForPreInvocation(coordObj, { nowMs: nowRef.ms + 5000 });
  assert.match(injected, /\[THREAD_STALL_ALERT\]/);
  assert.match(injected, /thr-d1/);

  // Next patrol sees it already delivered via PreInvocation -> zero duplicate send!
  coordState = 'RUN_STATE_IDLE';
  nowRef.ms = t0 + 13 * 60_000;
  const rAfterPre = await patrolProjectScope(wkA, { deps });
  assert.equal(rAfterPre.alertedCount, 0, 'PreInvocation delivery must arm cooldown and avoid duplicate send');
  assert.equal(sent.length, 1);
});

test('Issue #6: Cross-project isolation, Coordinator Rebind (#5), retiredCoordinatorIds guard, mid-delivery rebind safety, and Snooze', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-wd-iso-');
  const repoA = join(tempRoot, 'proj-alpha');
  const repoB = join(tempRoot, 'proj-beta');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  const t0 = Date.parse('2026-11-28T14:00:00.000Z');
  const nowRef = { ms: t0 };

  const reg = loadRegistry();
  const wkA = seedProject(reg, {
    repoPath: repoA,
    coordConvId: 'conv-coord-a-new',
    retiredCoordinatorIds: ['conv-coord-a-old'],
  });
  const wkB = seedProject(reg, {
    repoPath: repoB,
    coordConvId: 'conv-coord-b',
  });
  // Thread A still carries stale old coordinatorId in its record (simulating legacy pre-rebind thread)
  reg.threads['thr-a1'] = {
    threadId: 'thr-a1',
    conversationId: 'conv-thr-a1',
    coordinatorId: 'conv-coord-a-old',
    workspaceKey: wkA,
    title: 'Alpha stalled task',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 20 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 15 * 60_000).toISOString(),
  };
  reg.threads['thr-b1'] = {
    threadId: 'thr-b1',
    conversationId: 'conv-thr-b1',
    coordinatorId: 'conv-coord-b',
    workspaceKey: wkB,
    title: 'Beta stalled task',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 20 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 15 * 60_000).toISOString(),
  };
  saveRegistry(reg);
  makeTranscript(appDataDir, 'conv-thr-a1', [{ step_index: 0, type: 'USER_INPUT', content: 'a' }], t0 - 15 * 60_000);
  makeTranscript(appDataDir, 'conv-thr-b1', [{ step_index: 0, type: 'USER_INPUT', content: 'b' }], t0 - 15 * 60_000);

  const sent = [];
  const deps = {
    now: () => nowRef.ms,
    getConversation: async (cid) => ({
      conversation: {
        id: cid,
        state: cid.startsWith('conv-coord')
          ? { runState: 'RUN_STATE_IDLE' }
          : { runState: 'RUN_STATE_RUNNING', updateTime: new Date(t0 - 15 * 60_000).toISOString() },
      },
    }),
    invokeAgentApiSend: async (args) => {
      sent.push(args);
      return { queued: true };
    },
  };

  // 1. Patrol Project A -> ONLY scans thr-a1, routes to conv-coord-a-new (NEVER old retired, NEVER Project B)
  const rA = await patrolProjectScope(wkA, { deps });
  assert.equal(rA.checkedCount, 1);
  assert.equal(rA.alertedCount, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].conversationId, 'conv-coord-a-new');
  assert.equal(getThreadWatchdogSummary(loadRegistry(), wkB, 'thr-b1', nowRef.ms), null, 'Project B must remain untouched');

  // 2. Retired Coordinator is rejected fail-closed on manual patrol and snooze
  await assert.rejects(
    () => triggerWatchdogPatrol({ workspaceKey: wkA, coordinatorId: 'conv-coord-a-old', deps }),
    /retired/i,
  );
  await assert.rejects(
    () => snoozeWatchdogThread({ threadId: 'thr-a1', workspaceKey: wkA, coordinatorId: 'conv-coord-a-old', deps }),
    /retired/i,
  );

  // 3. Cross-project snooze / wakeCheck is rejected fail-closed
  await assert.rejects(
    () => snoozeWatchdogThread({ threadId: 'thr-b1', workspaceKey: wkA, coordinatorId: 'conv-coord-a-new', deps }),
    /Cross-project access denied/i,
  );

  // 4. Snooze suppresses further alerts until expiry or unsnooze
  const snRes = await snoozeWatchdogThread({
    threadId: 'thr-a1',
    minutes: 30,
    workspaceKey: wkA,
    coordinatorId: 'conv-coord-a-new',
    deps,
  });
  assert.equal(snRes.ok, true);
  assert.equal(snRes.action, 'snooze');
  assert.equal(snRes.threadWatchdog.snoozed, true);
  assert.equal(snRes.threadWatchdog.stalled, false);

  nowRef.ms = t0 + 15 * 60_000;
  const rDuringSnooze = await patrolProjectScope(wkA, { deps });
  assert.equal(rDuringSnooze.stalledCount, 0);
  assert.equal(rDuringSnooze.alertedCount, 0);
  assert.equal(sent.length, 1);

  // Unsnooze resumes monitoring cleanly
  const unsnRes = await snoozeWatchdogThread({
    threadId: 'thr-a1',
    clear: true,
    workspaceKey: wkA,
    coordinatorId: 'conv-coord-a-new',
    deps,
  });
  assert.equal(unsnRes.ok, true);
  assert.equal(unsnRes.action, 'unsnooze');

  // 5. Mid-delivery Coordinator rebind does NOT consume cooldown on old Coordinator -> stays pendingDelivery for new Coordinator!
  let rebindTriggered = false;
  const rMidRebind = await patrolProjectScope(wkB, {
    deps: {
      ...deps,
      invokeAgentApiSend: async (args) => {
        sent.push(args);
        if (!rebindTriggered) {
          rebindTriggered = true;
          mutateRegistry((freshReg) => {
            freshReg.coordinators[wkB].conversationId = 'conv-coord-b-v2';
            freshReg.coordinators[wkB].retiredCoordinatorIds = ['conv-coord-b'];
            freshReg.coordinators[wkB].rebindSeq = 1;
            freshReg.coordinators[wkB].reboundAt = new Date(nowRef.ms + 1).toISOString();
          });
        }
        return { queued: true };
      },
    },
  });
  assert.equal(rMidRebind.alertedCount, 0);
  assert.equal(rMidRebind.deferredCount, 1);
  assert.equal(rMidRebind.results[0].reason, 'coordinator_rebound_during_delivery');

  // Next patrol immediately delivers to conv-coord-b-v2!
  const rAfterRebind = await patrolProjectScope(wkB, { deps });
  assert.equal(rAfterRebind.alertedCount, 1);
  assert.equal(sent[sent.length - 1].conversationId, 'conv-coord-b-v2');

  // 6. Archiving a stalled thread immediately clears its watchdog state
  await archiveThread('thr-b1', { removeWorktree: false, workspaceKey: wkB, coordinatorId: 'conv-coord-b-v2' });
  assert.equal(getThreadWatchdogSummary(loadRegistry(), wkB, 'thr-b1', nowRef.ms), null);
});

test('Issue #6: Per-project re-entrancy mutex prevents stacking while keeping sibling projects independent, and scheduler cleans up all timers', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-wd-sched-');
  const repoA = join(tempRoot, 'proj-r-a');
  const repoB = join(tempRoot, 'proj-r-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  const t0 = Date.parse('2026-11-28T15:00:00.000Z');

  const reg = loadRegistry();
  const wkA = seedProject(reg, { repoPath: repoA, coordConvId: 'conv-ca' });
  const wkB = seedProject(reg, { repoPath: repoB, coordConvId: 'conv-cb' });
  reg.threads['thr-ra'] = {
    threadId: 'thr-ra',
    conversationId: 'conv-ra',
    coordinatorId: 'conv-ca',
    workspaceKey: wkA,
    title: 'Slow probe A',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 120_000).toISOString(),
    updatedAt: new Date(t0 - 60_000).toISOString(),
  };
  reg.threads['thr-rb'] = {
    threadId: 'thr-rb',
    conversationId: 'conv-rb',
    coordinatorId: 'conv-cb',
    workspaceKey: wkB,
    title: 'Fast probe B',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 120_000).toISOString(),
    updatedAt: new Date(t0 - 60_000).toISOString(),
  };
  saveRegistry(reg);

  let releaseProbeA;
  const probeAGate = new Promise((r) => {
    releaseProbeA = r;
  });
  let probeACount = 0;

  const slowDepsA = {
    now: () => t0,
    getConversation: async () => {
      probeACount++;
      await probeAGate;
      return { conversation: { state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date(t0 - 60_000).toISOString() } } };
    },
    invokeAgentApiSend: async () => ({ queued: true }),
  };

  // Start slow patrol on A; overlapping patrol on A skips immediately, while B completes freely!
  const pA1 = patrolProjectScope(wkA, { deps: slowDepsA });
  await new Promise((r) => setTimeout(r, 15));
  const pA2 = await patrolProjectScope(wkA, { deps: slowDepsA });
  assert.equal(pA2.skipped, true);
  assert.equal(pA2.reason, 'in_progress');
  assert.equal(probeACount, 1, 'Overlapping tick must not start a duplicate probe');

  const pB = await patrolProjectScope(wkB, {
    deps: {
      now: () => t0,
      getConversation: async () => ({
        conversation: { state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date(t0 - 60_000).toISOString() } },
      }),
      invokeAgentApiSend: async () => ({ queued: true }),
    },
  });
  assert.equal(pB.skipped, false, 'Project B must run independently without waiting for Project A');

  releaseProbeA();
  const resA1 = await pA1;
  assert.equal(resA1.ok, true);

  // Scheduler starts per-project runners only for enabled bound scopes and cleans up on stop()
  saveSettings({ scope: 'project', section: 'watchdog', workspaceKey: wkB, watchdog: { enabled: false } });
  const scheduler = createWatchdogScheduler({
    reconcileIntervalMs: 60_000,
    deps: {
      now: () => t0,
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
      invokeAgentApiSend: async () => ({ queued: true }),
    },
  });
  scheduler.start();
  assert.equal(scheduler.isRunning(), true);
  assert.deepEqual(scheduler.getActiveScopeKeys(), [wkA], 'Disabled Project B must not spawn a runner');

  // Re-enable Project B and reconcile -> runner joins cleanly
  saveSettings({ scope: 'project', section: 'watchdog', workspaceKey: wkB, watchdog: { enabled: true } });
  scheduler.reconcile();
  assert.deepEqual(scheduler.getActiveScopeKeys().sort(), [wkA, wkB].sort());

  scheduler.stop();
  assert.equal(scheduler.isRunning(), false);
  assert.deepEqual(scheduler.getActiveScopeKeys(), []);
});

test('Issue #6: Sidecar API rev 8, watchdog_patrol + topic_memory + unified_local_thread_id capabilities, write-API discipline, 3-locale I18N (zero middle dots), zero native dialogs, and LF line endings', () => {
  const mainMjs = readFileSync(new URL('../sidecars/threads/main.mjs', import.meta.url), 'utf8');
  const indexHtml = readFileSync(new URL('../sidecars/threads/index.html', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const themeCss = readFileSync(new URL('../sidecars/threads/theme.css', import.meta.url), 'utf8');
  const hookMjs = readFileSync(new URL('../scripts/hook-handler.mjs', import.meta.url), 'utf8');

  // 1. Backend routes, rev 23, capabilities union, lifecycle cleanup, and DIRECTIVE_VERSION=20 preserved
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*31\s*;/);
  assert.match(mainMjs, /['"]topic_memory['"]/);
  assert.match(mainMjs, /['"]watchdog_patrol['"]/);
  assert.match(mainMjs, /['"]unified_local_thread_id['"]/);
  assert.match(mainMjs, /registerDualApi\(['"]\/api\/watchdog_status['"]/);
  assert.match(mainMjs, /registerDualApi\(['"]\/api\/watchdog_patrol['"]/);
  assert.match(mainMjs, /registerDualApi\(['"]\/api\/watchdog_snooze['"]/);
  assert.match(mainMjs, /handleWatchdogStatus[\s\S]*?serverInfo:\s*buildServerInfo\(\)/);
  assert.match(mainMjs, /handleWatchdogPatrol[\s\S]*?serverInfo:\s*buildServerInfo\(\)/);
  assert.match(mainMjs, /handleWatchdogSnooze[\s\S]*?serverInfo:\s*buildServerInfo\(\)/);
  assert.match(mainMjs, /watchdogScheduler\.start\(\)/);
  assert.match(mainMjs, /watchdogScheduler\.stop\(\)/);
  assert.match(hookMjs, /const\s+DIRECTIVE_VERSION\s*=\s*25\s*;/);
  assert.match(hookMjs, /consumePendingWatchdogAlertsForPreInvocation/);

  // 2. Frontend rev 23, capability gating, write-API safety (timeoutMs: 0, allowGetFallback: false, res.action verification)
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*31\s*;/);
  assert.match(appJs, /function\s+supportsWatchdogPatrol\s*\(/);
  assert.match(appJs, /serverCapabilities\.has\(['"]watchdog_patrol['"]\)/);
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/watchdog_patrol['"][\s\S]*?timeoutMs:\s*0[\s\S]*?allowGetFallback:\s*false/,
  );
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/watchdog_snooze['"][\s\S]*?timeoutMs:\s*0[\s\S]*?allowGetFallback:\s*false/,
  );
  assert.match(appJs, /res\.action\s*!==\s*expectedAction/);
  assert.match(appJs, /isWatchdogInputFocused/);
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  // 3. HTML & CSS hooks
  for (const id of [
    'btn-watchdog-patrol',
    'settings-watchdog-card',
    'wd-enabled-seg',
    'set-wd-interval',
    'set-wd-stall',
    'set-wd-bgtask',
    'set-wd-mismatch',
    'set-wd-cooldown',
    'set-wd-escalated',
    'btn-wd-save',
    'btn-wd-reset',
    'btn-wd-patrol-now',
  ]) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `index.html must include #${id}`);
  }
  assert.match(themeCss, /\.wd-patrol-chip\s*\{/);
  assert.match(themeCss, /\.o2-stall-badge\s*\{/);
  assert.match(themeCss, /\.o2-th-stall\s*\{/);
  assert.match(themeCss, /\.wd-grid\s*\{/);

  // 4. 3-locale I18N completeness and zero middle dot in all new Watchdog strings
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
  const i18nCtx = {};
  vm.runInNewContext(`${appJs.slice(i18nStart, i18nEnd)}; this.I18N = I18N;`, i18nCtx);
  const I18N = i18nCtx.I18N;

  const strKeys = [
    'decisionAutoStallTitle',
    'decisionAutoStallInspectBtn',
    'decisionAutoStallSnoozeBtn',
    'wdPatrolBtn',
    'wdPatrolOffBtn',
    'wdPatrolBusy',
    'wdPatrolSkippedToast',
    'wdPatrolErrToast',
    'wdStalledBadge',
    'wdSnoozedBadge',
    'wdWakeBtn',
    'wdWakingBtn',
    'wdUnsnoozeBtn',
    'wdWakeSentToast',
    'wdWakeDeferredToast',
    'wdWakeHealthyToast',
    'wdUnsnoozedToast',
    'wdSnoozeErrToast',
    'wdUnsupportedErr',
    'wdHdr',
    'wdBadgeOn',
    'wdBadgeOff',
    'wdBadgeReload',
    'wdEnabledLabel',
    'wdEnabledOn',
    'wdEnabledOff',
    'wdDescGlobal',
    'wdIntervalLabel',
    'wdStallLabel',
    'wdBgTaskLabel',
    'wdMismatchLabel',
    'wdCooldownLabel',
    'wdEscalatedLabel',
    'wdSaveBtn',
    'wdSavingBtn',
    'wdResetGlobalBtn',
    'wdResetProjectBtn',
    'wdPatrolNowBtn',
    'wdSavedToast',
    'wdResetToast',
    'wdClearedProjToast',
    'wdSaveErr',
    'wdSourceProject',
    'wdSourceGlobal',
    'wdNeverPatrolled',
  ];
  const fnKeys = [
    ['decisionAutoStallSummary', ['Fix build', '12m']],
    ['wdPatrolStalledBtn', [2]],
    ['wdPatrolTip', [true, '1m ago', 10]],
    ['wdPatrolOkToast', [3, 1]],
    ['wdStallDetail', ['12m', true]],
    ['wdSnoozeDetail', ['25m']],
    ['wdSnoozeBtn', [30]],
    ['wdSnoozedToast', [30]],
    ['wdEnabledFollow', ['Enabled']],
    ['wdDescProject', ['DemoProj']],
    ['wdMetaLine', ['Global defaults', '1m ago', 1]],
  ];

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of strKeys) {
      const val = I18N[loc][k];
      assert.equal(typeof val, 'string', `Missing I18N.${loc}.${k}`);
      assert.ok(val.length > 0);
      assert.equal(val.includes('·'), false, `I18N.${loc}.${k} must not contain middle dot`);
    }
    for (const [k, args] of fnKeys) {
      const fn = I18N[loc][k];
      assert.equal(typeof fn, 'function', `Missing I18N.${loc}.${k}`);
      const rendered = String(fn(...args));
      assert.ok(rendered.length > 0);
      assert.equal(rendered.includes('\u00B7'), false, `I18N.${loc}.${k} output must not contain middle dot`);
      if (k === 'wdMetaLine') {
        assert.equal(rendered.includes(' | '), false, `I18N.${loc}.wdMetaLine must not contain ASCII pipe`);
      }
    }
    assert.equal(typeof I18N[loc].wdMetaParts, 'function', `Missing I18N.${loc}.wdMetaParts`);
    const metaParts = I18N[loc].wdMetaParts('Global defaults', '1m ago', 1, 30);
    assert.ok(Array.isArray(metaParts) && metaParts.length === 4);
    assert.equal(metaParts[3].kind, 'stalled');
    for (const mp of metaParts) {
      assert.equal(mp.text.includes(' | '), false);
      assert.equal(mp.text.includes('\u00B7'), false);
    }
  }

  // 5. Structured stall alert text also has zero middle dots across all 3 locales
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const msg = buildStallAlertMessage(
      {
        threadId: 'thr-084',
        localId: '#1',
        title: 'Watchdog check',
        conversationId: 'conv-084',
        coordinatorId: 'conv-coord',
        workspacePath: '/repo',
        stallReason: 'no_progress_running',
        stalledDurationMs: 720_000,
        lastProgressAt: '2026-11-28T10:00:00.000Z',
        runState: 'RUN_STATE_RUNNING',
        bucket: 'working',
        toolStepCount: 3,
        transcriptSize: 2048,
        hasPendingBgTask: false,
        alertNumber: 1,
      },
      loc,
    );
    assert.match(msg, /\[THREAD_STALL_ALERT\]/);
    assert.equal(msg.includes('·'), false, `buildStallAlertMessage(${loc}) must not contain middle dot`);
  }

  // 6. Strict LF line endings on all modified/added .mjs files
  for (const rel of [
    '../lib/watchdog.mjs',
    '../lib/store.mjs',
    '../scripts/hook-handler.mjs',
    '../sidecars/threads/main.mjs',
    '../tests/watchdog.test.mjs',
  ]) {
    const buf = readFileSync(new URL(rel, import.meta.url));
    assert.ok(!buf.includes(Buffer.from('\r')), `${rel} must use LF line endings`);
  }
});

test('Issue #6: Sidecar UI capability gating renders stalled badge/actions only when watchdog_patrol capability is present', () => {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const extractFn = (fnName) => {
    let start = appJs.indexOf(`async function ${fnName}(`);
    if (start === -1) start = appJs.indexOf(`function ${fnName}(`);
    assert.notEqual(start, -1, `Expected ${fnName} in app.js`);
    const bodyStart = appJs.indexOf('{', appJs.indexOf(')', start));
    let depth = 0;
    for (let i = bodyStart; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Unclosed ${fnName}`);
  };
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);

  const ctx = {
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    esc: (s) => String(s ?? ''),
    relTime: () => '12m',
    renderSegmentedMbar: () => '',
    cleanGoalSnippet: () => 'Fix bug',
    computeInlineSubtitle: () => 'Working…',
    formatModelDisplay: () => 'Gemini Pro',
    renderThreadUsageRow: () => '',
    isThreadCardOpen: () => true,
    getActiveMainWorkerConvId: () => '',
    ICONS: { chevronRight: '>' },
  };
  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    let serverCapabilities = new Set();
    let lastSnap = { watchdog: { defaultSnoozeMin: 30 } };
    const wdBusyThreadIds = new Set();
    ${extractFn('getLocalizedDecisionDisplay')}
    ${extractFn('renderO2ThreadCard')}
    this.setCaps = (arr) => { serverCapabilities = new Set(arr); };
    this.renderO2ThreadCard = renderO2ThreadCard;
    this.getLocalizedDecisionDisplay = getLocalizedDecisionDisplay;
    `,
    ctx,
  );

  const stalledThread = {
    threadId: 'thr-099',
    projectSeq: 3,
    localId: '#3',
    title: 'Stalled worker',
    bucket: 'working',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    watchdog: {
      state: 'stalled',
      stalled: true,
      snoozed: false,
      stallReason: 'no_progress_running',
      stalledDurationMs: 12 * 60_000,
      pendingDelivery: true,
    },
  };

  // Without watchdog_patrol capability: badge + detail still show, write buttons are gated off!
  ctx.setCaps([]);
  const htmlWithoutCap = ctx.renderO2ThreadCard(stalledThread);
  assert.match(htmlWithoutCap, /o2-stall-badge/);
  assert.match(htmlWithoutCap, /疑似停滞/);
  assert.doesNotMatch(htmlWithoutCap, /data-action="wd-wake"/);
  assert.doesNotMatch(htmlWithoutCap, /data-action="wd-snooze"/);

  // With watchdog_patrol capability: wake & snooze controls render cleanly!
  ctx.setCaps(['watchdog_patrol']);
  const htmlWithCap = ctx.renderO2ThreadCard(stalledThread);
  assert.match(htmlWithCap, /data-action="wd-wake"/);
  assert.match(htmlWithCap, /data-action="wd-snooze"/);
  assert.match(htmlWithCap, /立即唤醒检查/);
  assert.match(htmlWithCap, /暂缓 30m/);

  // Auto watchdog_stalled decision localizes cleanly with zero middle dots
  const locDec = ctx.getLocalizedDecisionDisplay({
    source: 'auto',
    autoKind: 'watchdog_stalled',
    threadTitle: 'Stalled worker',
    stalledDurationMs: 12 * 60_000,
    options: [
      { id: 'inspect_stalled', action: 'send_coordinator', label: 'Inspect' },
      { id: 'dismiss', action: 'dismiss', label: 'Snooze' },
    ],
  });
  assert.equal(locDec.title, '线程疑似停滞，待核查');
  assert.equal(locDec.options[0].label, '唤醒总控核查');
  assert.equal(locDec.options[1].label, '暂缓');
  assert.equal(locDec.summary.includes('·'), false);
});

test('Issue #6 P1-5: Atomic delivery claim prevents patrol + PreInvocation double-delivery, rolls back on send failure, and enforces token match', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-wd-p15-');
  const repoA = join(tempRoot, 'proj-p15');
  mkdirSync(repoA, { recursive: true });
  const t0 = Date.parse('2026-11-28T16:00:00.000Z');
  const nowRef = { ms: t0 };

  const reg = loadRegistry();
  const wkA = seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-p15' });
  reg.threads['thr-p15'] = {
    threadId: 'thr-p15',
    projectSeq: 1,
    localId: '#1',
    conversationId: 'conv-thr-p15',
    coordinatorId: 'conv-coord-p15',
    workspaceKey: wkA,
    title: 'Concurrent delivery race test',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 15 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 12 * 60_000).toISOString(),
  };
  saveRegistry(reg);
  makeTranscript(
    appDataDir,
    'conv-thr-p15',
    [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Race</USER_REQUEST>' }],
    t0 - 12 * 60_000,
  );

  // 1. Defer alert while Coordinator is RUNNING
  let coordState = 'RUN_STATE_RUNNING';
  const sent = [];
  let inFlightPreInvocationOutput = null;
  let observedDeliveringState = null;

  const baseDeps = {
    now: () => nowRef.ms,
    getConversation: async (cid) => ({
      conversation: {
        id: cid,
        state:
          cid === 'conv-coord-p15'
            ? { runState: coordState }
            : { runState: 'RUN_STATE_RUNNING', updateTime: new Date(t0 - 12 * 60_000).toISOString() },
      },
    }),
    invokeAgentApiSend: async (args) => {
      // Inspect persisted atomic claim state BEFORE delivery finishes
      const midReg = loadRegistry();
      const midEntry = midReg.watchdogState[wkA].threads['thr-p15'];
      observedDeliveringState = {
        deliveryState: midEntry.deliveryState,
        hasToken: Boolean(midEntry.deliveryClaimToken),
      };
      // Simulate PreInvocation firing immediately as agentapi wakes Coordinator
      inFlightPreInvocationOutput = consumePendingWatchdogAlertsForPreInvocation(
        midReg.coordinators[wkA],
        { nowMs: nowRef.ms },
      );
      sent.push(args);
      return { queued: true };
    },
  };

  const rDefer = await patrolProjectScope(wkA, { deps: baseDeps });
  assert.equal(rDefer.deferredCount, 1);
  assert.equal(rDefer.results[0].reason, 'coordinator_running');
  assert.equal(sent.length, 0);

  // 2. Coordinator turns IDLE -> patrol atomically claims `delivering` + token, so in-flight PreInvocation skips!
  coordState = 'RUN_STATE_IDLE';
  nowRef.ms = t0 + 30_000;
  const rDeliver = await patrolProjectScope(wkA, { deps: baseDeps });
  assert.equal(rDeliver.alertedCount, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(observedDeliveringState, { deliveryState: 'delivering', hasToken: true });
  assert.equal(
    inFlightPreInvocationOutput,
    '',
    'PreInvocation MUST skip entries atomically claimed in delivering state',
  );

  const afterEntry = loadRegistry().watchdogState[wkA].threads['thr-p15'];
  assert.equal(afterEntry.alertCount, 1, 'alertCount must increment ONCE (not double-counted)');
  assert.equal(afterEntry.deliveryState, '');
  assert.equal(afterEntry.deliveryClaimToken, '');
  assert.equal(afterEntry.pendingDelivery, false);
  // Cooldown must be 10m (alert #1), NOT 30m (alert #2)
  const cooldownDeltaMs = Date.parse(afterEntry.nextAlertEligibleAt) - nowRef.ms;
  assert.equal(cooldownDeltaMs, WATCHDOG_DEFAULTS.cooldownMin * 60_000);

  // 3. Reverse race: PreInvocation wins right before patrol's atomic claim -> patrol skips with ZERO send!
  nowRef.ms = t0 + 12 * 60_000; // past 10m cooldown -> eligible for alert #2
  coordState = 'RUN_STATE_RUNNING';
  await patrolProjectScope(wkA, { deps: baseDeps });
  assert.equal(loadRegistry().watchdogState[wkA].threads['thr-p15'].pendingDelivery, true);

  coordState = 'RUN_STATE_IDLE';
  nowRef.ms = t0 + 12 * 60_000 + 5_000;
  let preWonText = '';
  let secondPreText = '';
  const rPreWins = await patrolProjectScope(wkA, {
    deps: {
      ...baseDeps,
      getConversation: async (cid) => {
        if (cid === 'conv-coord-p15') {
          // Simulate PreInvocation racing right as patrol probes Coordinator IDLE
          const coordObj = loadRegistry().coordinators[wkA];
          preWonText = consumePendingWatchdogAlertsForPreInvocation(coordObj, { nowMs: nowRef.ms });
          secondPreText = consumePendingWatchdogAlertsForPreInvocation(coordObj, { nowMs: nowRef.ms });
        }
        return baseDeps.getConversation(cid);
      },
    },
  });
  assert.match(preWonText, /\[THREAD_STALL_ALERT\]/);
  assert.equal(secondPreText, '', 'Second PreInvocation call must return empty string');
  assert.equal(rPreWins.alertedCount, 0, 'Patrol must NOT double-send after PreInvocation claimed');
  assert.equal(sent.length, 1, 'Total agentapi sends must remain 1');
  assert.equal(loadRegistry().watchdogState[wkA].threads['thr-p15'].alertCount, 2);

  // 4. Delivery failure rolls back atomic `delivering` claim cleanly back to `pending` so retry/PreInvocation works
  nowRef.ms = t0 + 45 * 60_000; // past 30m escalated cooldown -> eligible for alert #3
  const rFail = await patrolProjectScope(wkA, {
    deps: {
      ...baseDeps,
      invokeAgentApiSend: async () => {
        throw new Error('agentapi timeout');
      },
    },
  });
  assert.equal(rFail.alertedCount, 0);
  assert.equal(rFail.deferredCount, 1);
  assert.equal(rFail.results[0].reason, 'delivery_failed');

  const failedEntry = loadRegistry().watchdogState[wkA].threads['thr-p15'];
  assert.equal(failedEntry.deliveryState, 'pending');
  assert.equal(failedEntry.deliveryClaimToken, '');
  assert.equal(failedEntry.pendingDelivery, true);
  assert.equal(failedEntry.pendingDeliveryReason, 'delivery_failed');
  assert.equal(failedEntry.alertCount, 2, 'Failed send must not increment alertCount');

  // After failure rollback, PreInvocation can safely claim and deliver alert #3
  const recoveredViaPre = consumePendingWatchdogAlertsForPreInvocation(
    loadRegistry().coordinators[wkA],
    { nowMs: nowRef.ms + 1000 },
  );
  assert.match(recoveredViaPre, /\[THREAD_STALL_ALERT\]/);
  assert.equal(loadRegistry().watchdogState[wkA].threads['thr-p15'].alertCount, 3);

  // 5. Token mismatch guard: concurrent snooze during in-flight send prevents post-send commit from overwriting snooze
  nowRef.ms = t0 + 110 * 60_000; // past 60m cooldown -> eligible for alert #4
  const rTokenLost = await patrolProjectScope(wkA, {
    deps: {
      ...baseDeps,
      invokeAgentApiSend: async () => {
        // User snoozes the thread while send is in flight (clears deliveryClaimToken)
        await snoozeWatchdogThread({
          threadId: 'thr-p15',
          minutes: 30,
          workspaceKey: wkA,
          coordinatorId: 'conv-coord-p15',
          deps: { now: () => nowRef.ms + 500 },
        });
        return { queued: true };
      },
    },
  });
  assert.equal(rTokenLost.alertedCount, 0);
  assert.equal(rTokenLost.results[0].reason, 'claim_superseded');
  const snoozedAfter = loadRegistry().watchdogState[wkA].threads['thr-p15'];
  assert.equal(snoozedAfter.state, 'snoozed', 'Token mismatch must never overwrite newer snooze state');
  assert.equal(snoozedAfter.alertCount, 3, 'Token mismatch must not increment alertCount');
});

test('Issue #6 P1-6: Multi-thread patrol batches alerts into a single Coordinator send and fails closed when Coordinator probe fails', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-wd-p16-');
  const repoA = join(tempRoot, 'proj-p16');
  mkdirSync(repoA, { recursive: true });
  const t0 = Date.parse('2026-11-28T17:00:00.000Z');
  const nowRef = { ms: t0 };

  const reg = loadRegistry();
  const wkA = seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-p16' });
  for (const [idx, tid] of ['thr-m1', 'thr-m2'].entries()) {
    reg.threads[tid] = {
      threadId: tid,
      projectSeq: idx + 1,
      localId: `#${idx + 1}`,
      conversationId: `conv-${tid}`,
      coordinatorId: 'conv-coord-p16',
      workspaceKey: wkA,
      title: `Stalled worker ${idx + 1}`,
      runState: 'RUN_STATE_RUNNING',
      bucket: 'working',
      archived: false,
      createdAt: new Date(t0 - 20 * 60_000).toISOString(),
      updatedAt: new Date(t0 - 15 * 60_000).toISOString(),
    };
    makeTranscript(
      appDataDir,
      `conv-${tid}`,
      [{ step_index: 0, type: 'USER_INPUT', content: `<USER_REQUEST>Task ${idx + 1}</USER_REQUEST>` }],
      t0 - 15 * 60_000,
    );
  }
  saveRegistry(reg);

  // 1. Coordinator LS probe throws -> MUST fail-closed (defer with coordinator_state_unknown, ZERO sends)
  const sent = [];
  let coordProbeMode = 'throw';
  const makeDeps = () => ({
    now: () => nowRef.ms,
    getConversation: async (cid) => {
      if (cid === 'conv-coord-p16') {
        if (coordProbeMode === 'throw') throw new Error('LS unreachable');
        if (coordProbeMode === 'empty') return { conversation: { id: cid, state: {} } };
        return { conversation: { id: cid, state: { runState: coordProbeMode } } };
      }
      return {
        conversation: {
          id: cid,
          state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date(t0 - 15 * 60_000).toISOString() },
        },
      };
    },
    invokeAgentApiSend: async (args) => {
      // Coordinator immediately transitions to RUNNING as soon as alert #1 wakes it!
      assert.equal(coordProbeMode, 'RUN_STATE_IDLE', 'Must NEVER send when Coordinator is already RUNNING');
      coordProbeMode = 'RUN_STATE_RUNNING';
      sent.push(args);
      return { queued: true };
    },
  });

  const rErr = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(rErr.stalledCount, 2);
  assert.equal(rErr.alertedCount, 0);
  assert.equal(rErr.deferredCount, 2);
  assert.equal(sent.length, 0, 'Probe error must fail-closed with zero sends');
  assert.ok(rErr.results.every((r) => r.reason === 'coordinator_state_unknown'));

  // 2. Coordinator LS probe returns empty runState -> STILL fail-closed!
  coordProbeMode = 'empty';
  nowRef.ms = t0 + 10_000;
  const rEmpty = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(rEmpty.alertedCount, 0);
  assert.equal(rEmpty.deferredCount, 2);
  assert.equal(sent.length, 0, 'Unknown/empty Coordinator runState must fail-closed');
  assert.ok(rEmpty.results.every((r) => r.reason === 'coordinator_state_unknown'));

  // 3. Coordinator turns IDLE -> BOTH stalled threads batched into ONE single invokeAgentApiSend!
  coordProbeMode = 'RUN_STATE_IDLE';
  nowRef.ms = t0 + 30_000;
  const rBatch = await patrolProjectScope(wkA, { deps: makeDeps() });
  assert.equal(rBatch.stalledCount, 2);
  assert.equal(rBatch.alertedCount, 2);
  assert.equal(rBatch.deferredCount, 0);
  assert.equal(sent.length, 1, 'Multi-thread patrol cycle must send at most ONE batched alert to Coordinator');
  assert.match(sent[0].message, /\[THREAD_STALL_ALERT\]/);
  assert.match(sent[0].message, /thr-m1/);
  assert.match(sent[0].message, /thr-m2/);
  assert.ok(rBatch.results.every((r) => r.delivered === true && r.batched === true));
  assert.equal(loadRegistry().watchdogState[wkA].threads['thr-m1'].alertCount, 1);
  assert.equal(loadRegistry().watchdogState[wkA].threads['thr-m2'].alertCount, 1);

  // 4. Batch formatter produces zero middle dots across all 3 locales
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const batchMsg = buildBatchStallAlertMessage(
      [
        { threadId: 'thr-m1', title: 'One', stallReason: 'no_progress_running', stalledDurationMs: 600_000 },
        { threadId: 'thr-m2', title: 'Two', stallReason: 'state_mismatch_idle_working', stalledDurationMs: 180_000 },
      ],
      loc,
    );
    assert.match(batchMsg, /\[THREAD_STALL_ALERT\]/);
    assert.match(batchMsg, /thr-m1/);
    assert.match(batchMsg, /thr-m2/);
    assert.equal(batchMsg.includes('·'), false, `buildBatchStallAlertMessage(${loc}) must not contain middle dot`);
  }
});

test('Issue #6 P1-7: Model reset (explicit section="models" or legacy empty section) never wipes global or project watchdog config', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-wd-p17-');
  const repoA = join(tempRoot, 'proj-p17');
  mkdirSync(repoA, { recursive: true });
  const wkA = normalizeKey(repoA);

  // Seed custom global + project settings for BOTH models and watchdog
  saveSettings({
    scope: 'global',
    worktreeModel: 'gemini-4-neon-xhigh',
    readOnlyModel: 'gemini-4-neon-low',
    reviewModel: 'claude-opus-4-6-thinking',
  });
  saveSettings({
    scope: 'global',
    section: 'watchdog',
    watchdog: { enabled: false, patrolIntervalSec: 45, stallThresholdMin: 18 },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    worktreeModel: 'gemini-4-neon-low',
    reviewModel: 'claude-opus-4-6',
  });
  saveSettings({
    scope: 'project',
    section: 'watchdog',
    workspaceKey: wkA,
    watchdog: { enabled: true, stallThresholdMin: 14, cooldownMin: 7 },
  });

  // 1. Legacy global reset (omitting `section`) resets ONLY model defaults -> preserves global watchdog!
  saveSettings({ scope: 'global', reset: true });
  let cur = loadSettings();
  assert.deepEqual(cur.defaults, {
    worktreeModel: 'inherit',
    readOnlyModel: 'inherit',
    reviewModel: 'inherit',
  });
  assert.equal(cur.watchdog.enabled, false, 'Empty-section global reset must preserve global watchdog.enabled');
  assert.equal(cur.watchdog.patrolIntervalSec, 45);
  assert.equal(cur.watchdog.stallThresholdMin, 18);

  // 2. Explicit `section: 'models'` global reset via fast endpoint also preserves global watchdog
  saveSettings({ scope: 'global', worktreeModel: 'gemini-4-neon-xhigh' });
  const fastGlobalRes = await saveSettingsWithFastResponse({
    scope: 'global',
    section: 'models',
    reset: true,
  });
  assert.equal(fastGlobalRes.ok, true);
  assert.equal(fastGlobalRes.settings.defaults.worktreeModel, 'inherit');
  assert.equal(fastGlobalRes.settings.watchdog.patrolIntervalSec, 45);

  // 3. Legacy project reset (omitting `section`) clears ONLY project model overrides -> preserves project watchdog!
  saveSettings({ scope: 'project', workspaceKey: wkA, reset: true });
  cur = loadSettings();
  assert.equal(cur.projects[wkA].worktreeModel, '');
  assert.equal(cur.projects[wkA].reviewModel, '');
  assert.equal(cur.projects[wkA].watchdog.enabled, true, 'Empty-section project reset must preserve project watchdog');
  assert.equal(cur.projects[wkA].watchdog.stallThresholdMin, 14);
  assert.equal(cur.projects[wkA].watchdog.cooldownMin, 7);

  // 4. Watchdog-only reset clears ONLY watchdog while preserving newly saved project model overrides
  saveSettings({ scope: 'project', workspaceKey: wkA, worktreeModel: 'gemini-4-neon-xhigh' });
  const fastWdReset = await saveSettingsWithFastResponse({
    scope: 'project',
    section: 'watchdog',
    workspaceKey: wkA,
    reset: true,
  });
  assert.equal(fastWdReset.ok, true);
  assert.equal(fastWdReset.settings.projects[wkA].worktreeModel, 'gemini-4-neon-xhigh');
  assert.equal(fastWdReset.settings.projects[wkA].watchdog, undefined);

  // 5. Unscoped legacy reset preserves global watchdog & project watchdog overrides unless section === 'all'
  saveSettings({
    scope: 'project',
    section: 'watchdog',
    workspaceKey: wkA,
    watchdog: { stallThresholdMin: 22 },
  });
  saveSettings({ reset: true });
  cur = loadSettings();
  assert.equal(cur.watchdog.patrolIntervalSec, 45, 'Unscoped legacy reset must preserve global watchdog');
  assert.equal(cur.projects[wkA].worktreeModel, '');
  assert.equal(cur.projects[wkA].watchdog.stallThresholdMin, 22);

  // 6. Frontend submitSettingsSave explicitly passes section: 'models' on both save and reset
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const saveStart = appJs.indexOf('async function submitSettingsSave(');
  const saveEnd = appJs.indexOf('async function loadSelectableModels(', saveStart);
  assert.notEqual(saveStart, -1);
  assert.notEqual(saveEnd, -1);

  const posted = [];
  const ctx = {
    L: () => ({
      settingsSaving: 'Saving',
      settingsSave: 'Save',
      settingsSavedToast: 'Saved',
      settingsResetToast: 'Reset',
      settingsClearedProjectToast: 'Cleared',
      settingsSaveErr: 'Err',
    }),
    syncHostConversationScope: async () => false,
    buildScopePayload: (extra = {}) => ({ workspace: '/repo', ...extra }),
    readSettingsSlotValue: () => 'inherit',
    postApi: async (url, getUrl, payload) => {
      posted.push({ url, payload });
      return { ok: true, settings: {}, effective: {}, scopeKey: '/repo' };
    },
    populateDispatchModelSelect: () => {},
    renderSettingsScreen: () => {},
    loadSettingsData: () => {},
    flashToast: () => {},
    syncSettingsActionState: () => {},
  };
  vm.runInNewContext(
    `
    let settingsSaving = false;
    let settingsScope = 'global';
    let loadedSettingsData = { scopeKey: '/repo' };
    let activeScopeKey = '/repo';
    let settingsDirtyByUser = true;
    const API_WRITE_TIMEOUT_MS = 10000;
    const elSettingsErr = { hidden: true, textContent: '' };
    const elBtnSettingsSave = { disabled: false, textContent: 'Save' };
    const elBtnSettingsReset = { disabled: false };
    ${appJs.slice(saveStart, saveEnd)}
    this.submitSettingsSave = submitSettingsSave;
    `,
    ctx,
  );
  await ctx.submitSettingsSave(true);
  await ctx.submitSettingsSave(false);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].payload.reset, true);
  assert.equal(posted[0].payload.section, 'models', 'Model Reset must explicitly send section: "models"');
  assert.equal(posted[1].payload.reset, false);
  assert.equal(posted[1].payload.section, 'models', 'Model Save must explicitly send section: "models"');
});

test('Issue #6 P1-8: Threads waiting on user action (ask_question / confirmation prompt / bucket="waiting") never false-positive as stalled', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-wd-p18-');
  const repoA = join(tempRoot, 'proj-p18');
  mkdirSync(repoA, { recursive: true });
  const t0 = Date.parse('2026-11-28T18:00:00.000Z');
  const nowRef = { ms: t0 };

  const reg = loadRegistry();
  const wkA = seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-p18' });

  // Thread 1: Called `ask_question` and remains RUN_STATE_RUNNING for 15m (> 10m stallThresholdMin)
  reg.threads['thr-ask-run'] = {
    threadId: 'thr-ask-run',
    conversationId: 'conv-thr-ask-run',
    coordinatorId: 'conv-coord-p18',
    workspaceKey: wkA,
    title: 'Waiting on ask_question choice',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(t0 - 20 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 15 * 60_000).toISOString(),
  };
  makeTranscript(
    appDataDir,
    'conv-thr-ask-run',
    [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Deploy option</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Which env?', options: ['Staging', 'Prod'] }] } }],
      },
    ],
    t0 - 15 * 60_000,
  );

  // Thread 2: Asked confirmation question in plain text and went RUN_STATE_IDLE without final summary (> 2m grace)
  reg.threads['thr-ask-idle'] = {
    threadId: 'thr-ask-idle',
    conversationId: 'conv-thr-ask-idle',
    coordinatorId: 'conv-coord-p18',
    workspaceKey: wkA,
    title: 'Waiting on user confirmation in IDLE',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    lastSummary: '',
    createdAt: new Date(t0 - 12 * 60_000).toISOString(),
    updatedAt: new Date(t0 - 5 * 60_000).toISOString(),
  };
  makeTranscript(
    appDataDir,
    'conv-thr-ask-idle',
    [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Check schema</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: '请确认是否需要一并迁移历史表？' },
    ],
    t0 - 5 * 60_000,
  );

  // Seed prior `watching` state on thr-ask-idle to verify silent_exit_no_summary does NOT fire
  reg.watchdogState[wkA] = {
    scopeKey: wkA,
    coordinatorId: 'conv-coord-p18',
    updatedAt: new Date(t0 - 5 * 60_000).toISOString(),
    threads: {
      'thr-ask-idle': {
        state: 'watching',
        stalled: false,
        lastProgressAt: new Date(t0 - 5 * 60_000).toISOString(),
        mismatchSinceAt: new Date(t0 - 4 * 60_000).toISOString(),
        updatedAt: new Date(t0 - 5 * 60_000).toISOString(),
      },
    },
  };
  saveRegistry(reg);

  const sent = [];
  const res = await patrolProjectScope(wkA, {
    deps: {
      now: () => nowRef.ms,
      getConversation: async (cid) => ({
        conversation: {
          id: cid,
          state:
            cid === 'conv-thr-ask-run'
              ? { runState: 'RUN_STATE_RUNNING', updateTime: new Date(t0 - 15 * 60_000).toISOString() }
              : { runState: 'RUN_STATE_IDLE', updateTime: new Date(t0 - 5 * 60_000).toISOString() },
        },
      }),
      invokeAgentApiSend: async (args) => {
        sent.push(args);
        return { queued: true };
      },
    },
  });
  assert.equal(res.stalledCount, 0, 'Threads awaiting user input/confirmation must never be flagged as stalled');
  assert.equal(res.alertedCount, 0);
  assert.equal(sent.length, 0);

  // 3. Direct state machine check: bucket === 'waiting' never stalls and clears any prior stalled state
  const waitEval = evaluateThreadWatchdogState({
    thread: {
      threadId: 'thr-wait-bucket',
      runState: 'RUN_STATE_RUNNING',
      bucket: 'waiting',
      archived: false,
      createdAt: new Date(t0 - 30 * 60_000).toISOString(),
      updatedAt: new Date(t0 - 20 * 60_000).toISOString(),
    },
    signals: {
      runState: 'RUN_STATE_RUNNING',
      bucket: 'waiting',
      needsUserAction: false,
      toolStepCount: 1,
      transcriptStat: { exists: true, size: 120, mtimeMs: t0 - 20 * 60_000 },
    },
    prevEntry: {
      state: 'stalled',
      stalled: true,
      stallReason: 'no_progress_running',
      stallFingerprint: 'no_progress_running|s:1|b:120|rs:RUN_STATE_RUNNING|bg:0',
      updatedAt: new Date(t0 - 5 * 60_000).toISOString(),
    },
    config: WATCHDOG_DEFAULTS,
    nowMs: t0,
  });
  assert.equal(waitEval.stalled, false);
  assert.equal(waitEval.shouldAlert, false);
  assert.equal(waitEval.recovered, true);
  assert.equal(waitEval.skipReason, 'waiting_user_action');
  assert.equal(waitEval.entry.state, 'cleared');
});

test('Issue #55: evaluateThreadWatchdogState suppresses codex_process_failed when turn.completed + exitCode 0 + !hasTurnError are present, while preserving true failure alerts', () => {
  const t0 = Date.UTC(2026, 11, 3, 8, 0, 0);

  // 1. Stale abnormalExit + waitingReason=error on thread whose events confirm clean turn.completed + exitCode 0 -> must clear, zero stall
  const cleanEval = evaluateThreadWatchdogState({
    thread: {
      threadId: 'thr-wd-55-clean',
      engine: 'codex',
      runState: 'RUN_STATE_IDLE',
      bucket: 'waiting',
      waitingReason: 'error',
      archived: false,
      codex: {
        abnormalExit: true,
        exitCode: 0,
        exitSignal: '',
        exitedAt: new Date(t0 - 60_000).toISOString(),
      },
      createdAt: new Date(t0 - 120_000).toISOString(),
      updatedAt: new Date(t0 - 60_000).toISOString(),
    },
    signals: {
      runState: 'RUN_STATE_IDLE',
      bucket: 'waiting',
      waitingReason: 'error',
      codexAbnormalExit: true,
      liveAct: {
        turnCompletedInCurrentTurn: true,
        hasTurnError: false,
        turnExitCode: 0,
        turnExitSignal: '',
      },
      completion: {
        turnCompletedInCurrentTurn: true,
        hasTurnError: false,
        fullReport: '### 线程总结\n完成',
        stepIndex: 5,
      },
      transcriptStat: { exists: true, size: 512, mtimeMs: t0 - 60_000 },
    },
    prevEntry: {
      state: 'stalled',
      stalled: true,
      stallReason: 'codex_process_failed',
      stallFingerprint: 'codex_process_failed|s:0|b:512|rs:RUN_STATE_IDLE|bg:0',
      updatedAt: new Date(t0 - 30_000).toISOString(),
    },
    config: WATCHDOG_DEFAULTS,
    nowMs: t0,
  });
  assert.equal(cleanEval.stalled, false);
  assert.equal(cleanEval.shouldAlert, false);
  assert.equal(cleanEval.recovered, true);
  assert.equal(cleanEval.skipReason, 'idle');
  assert.equal(cleanEval.entry.state, 'cleared');

  // 2. Genuine failure (hasTurnError: true or non-zero exitCode) still raises codex_process_failed
  const realFailEval = evaluateThreadWatchdogState({
    thread: {
      threadId: 'thr-wd-55-fail',
      engine: 'codex',
      runState: 'RUN_STATE_IDLE',
      bucket: 'waiting',
      waitingReason: 'error',
      archived: false,
      codex: {
        abnormalExit: true,
        exitCode: 1,
        exitSignal: '',
        exitedAt: new Date(t0 - 60_000).toISOString(),
      },
      createdAt: new Date(t0 - 120_000).toISOString(),
      updatedAt: new Date(t0 - 60_000).toISOString(),
    },
    signals: {
      runState: 'RUN_STATE_IDLE',
      bucket: 'waiting',
      waitingReason: 'error',
      codexAbnormalExit: true,
      liveAct: {
        turnCompletedInCurrentTurn: false,
        hasTurnError: true,
        turnExitCode: 1,
        turnExitSignal: '',
      },
      completion: {
        turnCompletedInCurrentTurn: false,
        hasTurnError: true,
      },
      transcriptStat: { exists: true, size: 512, mtimeMs: t0 - 60_000 },
    },
    config: WATCHDOG_DEFAULTS,
    nowMs: t0,
  });
  assert.equal(realFailEval.stalled, true);
  assert.equal(realFailEval.shouldAlert, true);
  assert.equal(realFailEval.entry.stallReason, 'codex_process_failed');
});

test('Issue #55 Review thr-426 [P1-1][P1-2][P2-1]: intermediate agent_message crash triggers codex_process_failed without washout, multi-turn crash never backfills Turn-1 lastCompletedAt, and turn.completed+signal fails closed', async (t) => {
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-wd-55-rev-');
  t.after(() => resetCodexEventsCache());
  const repoA = join(tempRoot, 'proj-codex-rev');
  mkdirSync(repoA, { recursive: true });
  const wkA = normalizeKey(repoA);

  const t1DoneIso = '2026-01-01T01:00:00.000Z';
  const t2StartIso = '2026-01-02T00:00:00.000Z';
  const nowMs = Date.parse('2026-01-02T00:10:00.000Z');
  const nowIso = new Date(nowMs).toISOString();

  // 1. [P1-1] Intermediate agent_message before tool call, then dead process without turn.completed / pt.turn_exit
  const midTid = 'thr-wd-55-midmsg';
  const midRunDir = join(stateDir, 'codex-runs', midTid);
  const midEvPath = join(midRunDir, 'events.jsonl');
  mkdirSync(midRunDir, { recursive: true });
  writeFileSync(
    midEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Analyze repo', createdAt: t2StartIso }),
      JSON.stringify({ type: 'thread.started', thread_id: '019cf055-mid-1111' }),
      JSON.stringify({ type: 'turn.started', ptTimestamp: t2StartIso }),
      JSON.stringify({
        type: 'item.completed',
        ptTimestamp: '2026-01-02T00:00:15.000Z',
        item: {
          id: 'item_mid_msg',
          type: 'agent_message',
          text: 'Checking repository files first...\n\n### 线程总结\n准备调用工具检查源码。',
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 2. [P1-2] Multi-turn crash: Turn 1 had turn.completed at t1DoneIso, Turn 2 started at t2StartIso and died without turn.completed / pt.turn_exit
  const multiTid = 'thr-wd-55-multicrash';
  const multiRunDir = join(stateDir, 'codex-runs', multiTid);
  const multiEvPath = join(multiRunDir, 'events.jsonl');
  mkdirSync(multiRunDir, { recursive: true });
  writeFileSync(
    multiEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1 ok', createdAt: '2026-01-01T00:59:00.000Z' }),
      JSON.stringify({ type: 'thread.started', thread_id: '019cf055-multi-2222' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Turn 1 done' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: t1DoneIso }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: t1DoneIso }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2 crash', createdAt: t2StartIso }),
      JSON.stringify({ type: 'turn.started', ptTimestamp: t2StartIso }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm2_mid', type: 'agent_message', text: 'Intermediate message in Turn 2' } }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 3. [P2-1] turn.completed + fatal SIGKILL signal must fail closed in Watchdog
  const sigTid = 'thr-wd-55-sigkill';
  const sigRunDir = join(stateDir, 'codex-runs', sigTid);
  const sigEvPath = join(sigRunDir, 'events.jsonl');
  mkdirSync(sigRunDir, { recursive: true });
  writeFileSync(
    sigEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn killed after turn.completed', createdAt: t2StartIso }),
      JSON.stringify({ type: 'turn.started', ptTimestamp: t2StartIso }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm_sig', type: 'agent_message', text: 'Done before kill' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-01-02T00:01:00.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: null, signal: 'SIGKILL', endedAt: '2026-01-02T00:01:01.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const reg = loadRegistry();
  seedProject(reg, { repoPath: repoA, coordConvId: 'conv-coord-55-rev' });
  reg.threads[midTid] = {
    threadId: midTid,
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: `codex:${midTid}`,
    coordinatorId: 'conv-coord-55-rev',
    workspaceKey: wkA,
    workspacePath: repoA,
    repoRoot: repoA,
    engine: 'codex',
    threadType: 'readonly',
    title: 'Mid-message crash',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    codex: {
      runDir: midRunDir,
      eventsFile: midEvPath,
      turnSeq: 1,
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
    },
    createdAt: t2StartIso,
    updatedAt: '2026-01-02T00:00:15.000Z',
  };
  reg.threads[multiTid] = {
    threadId: multiTid,
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: `codex:${multiTid}`,
    coordinatorId: 'conv-coord-55-rev',
    workspaceKey: wkA,
    workspacePath: repoA,
    repoRoot: repoA,
    engine: 'codex',
    threadType: 'readonly',
    title: 'Multi-turn Turn 2 crash',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    lastCompletedAt: t1DoneIso,
    lastSummary: 'Turn 1 done',
    codex: {
      runDir: multiRunDir,
      eventsFile: multiEvPath,
      turnSeq: 2,
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
    },
    createdAt: '2026-01-01T00:59:00.000Z',
    updatedAt: t2StartIso,
  };
  reg.threads[sigTid] = {
    threadId: sigTid,
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: `codex:${sigTid}`,
    coordinatorId: 'conv-coord-55-rev',
    workspaceKey: wkA,
    workspacePath: repoA,
    repoRoot: repoA,
    engine: 'codex',
    threadType: 'readonly',
    title: 'Signal after turn.completed',
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    waitingReason: '',
    archived: false,
    codex: {
      runDir: sigRunDir,
      eventsFile: sigEvPath,
      turnSeq: 1,
      exitedAt: '2026-01-02T00:01:01.000Z',
      exitCode: null,
      exitSignal: 'SIGKILL',
      abnormalExit: false,
    },
    createdAt: t2StartIso,
    updatedAt: '2026-01-02T00:01:01.000Z',
  };
  saveRegistry(reg);

  const sentAlerts = [];
  const res = await patrolProjectScope(wkA, {
    manual: true,
    deps: {
      now: () => nowMs,
      isCodexThreadProcessRunning: () => false,
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
      invokeAgentApiSend: async (args) => {
        sentAlerts.push(args);
        return { queued: true };
      },
    },
  });

  assert.equal(res.stalledCount, 3, 'All 3 failed Codex scenarios must trigger codex_process_failed');
  assert.equal(res.alertedCount, 3);
  assert.equal(sentAlerts.length, 1);
  assert.match(sentAlerts[0].message, /codex_process_failed/);
  assert.match(sentAlerts[0].message, /thr-001/);
  assert.match(sentAlerts[0].message, /thr-002/);
  assert.match(sentAlerts[0].message, /thr-003/);

  const afterReg = loadRegistry();
  const healedMid = afterReg.threads[midTid];
  assert.equal(healedMid.runState, 'RUN_STATE_IDLE');
  assert.equal(healedMid.bucket, 'waiting');
  assert.equal(healedMid.waitingReason, 'error');
  assert.equal(healedMid.codex.abnormalExit, true);
  assert.equal(healedMid.codex.exitedAt, nowIso);

  const healedMulti = afterReg.threads[multiTid];
  assert.equal(healedMulti.runState, 'RUN_STATE_IDLE');
  assert.equal(healedMulti.bucket, 'waiting');
  assert.equal(healedMulti.waitingReason, 'error');
  assert.equal(healedMulti.codex.abnormalExit, true);
  assert.equal(
    healedMulti.codex.exitedAt,
    nowIso,
    'Turn 2 crash exitedAt must use nowIso, NEVER Turn 1 historical lastCompletedAt',
  );
  assert.notEqual(healedMulti.codex.exitedAt, t1DoneIso);
  assert.equal(healedMulti.lastCompletedAt, t1DoneIso);

  const healedSig = afterReg.threads[sigTid];
  assert.equal(healedSig.codex.abnormalExit, true);
  assert.equal(healedSig.waitingReason, 'error');
});
