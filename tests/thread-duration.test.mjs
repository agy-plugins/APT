import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  loadRegistry,
  normalizeKey,
  resetStorePerfCaches,
  saveRegistry,
  syncThreads,
} from '../lib/store.mjs';
import {
  extractTranscriptDuration,
  getTranscriptCacheStats,
  getTranscriptPath,
  resetTranscriptCaches,
} from '../lib/transcript.mjs';

const APP_JS_PATH = new URL('../sidecars/threads/app.js', import.meta.url);
const CSS_PATH = new URL('../sidecars/threads/theme.css', import.meta.url);
const MAIN_MJS_PATH = new URL('../sidecars/threads/main.mjs', import.meta.url);

function extractFunctionSource(sourceLf, fnName) {
  let start = sourceLf.indexOf(`async function ${fnName}(`);
  if (start === -1) start = sourceLf.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `${fnName} must exist in sidecars/threads/app.js`);
  const bodyStart = sourceLf.indexOf('{', sourceLf.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Could not find body brace for ${fnName}`);
  let depth = 0;
  for (let i = bodyStart; i < sourceLf.length; i++) {
    const ch = sourceLf[i];
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return sourceLf.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function extractI18nSource(sourceLf) {
  const start = sourceLf.indexOf('const I18N = {');
  assert.notEqual(start, -1, 'I18N object must exist');
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < sourceLf.length; i++) {
    const ch = sourceLf[i];
    if (ch === '{') {
      depth++;
      inBrace = true;
    } else if (ch === '}') {
      depth--;
      if (inBrace && depth === 0) {
        return sourceLf.slice(start, i + 1);
      }
    }
  }
  throw new Error('Could not find closing brace for I18N');
}

function loadUiDurationHelpers({ domById = new Map() } = {}) {
  const appSource = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const cssSource = readFileSync(CSS_PATH, 'utf8').replace(/\r\n/g, '\n');

  const i18nCode = extractI18nSource(appSource);
  const fns = [
    'relTime',
    'isThreadCardOpen',
    'renderSegmentedMbar',
    'cleanGoalSnippet',
    'formatTokenCount',
    'formatDuration',
    'parseDurationEpochMs',
    'computeLiveDurationMs',
    'formatDurationCreatedAt',
    'buildThreadDurationTelemetry',
    'renderThreadUsageRow',
    'renderO2ThreadCard',
    'refreshLiveThreadDurations',
  ]
    .map((name) => extractFunctionSource(appSource, name))
    .join('\n\n');

  const sandbox = {
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Date,
    Map,
    Set,
    document: {
      getElementById: (id) => domById.get(id) || null,
    },
  };

  vm.runInNewContext(
    `
    ${i18nCode};
    let curLocale = 'zh-CN';
    let lastSnap = null;
    const threadOpenState = new Map();
    const wdBusyThreadIds = new Set();
    const serverCapabilities = new Set(['watchdog_patrol']);
    const ICONS = { check: '<svg></svg>', chevronRight: '<svg></svg>' };
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    const getActiveMainWorkerConvId = () => '';
    const computeInlineSubtitle = (th) => th.activeTool || (th.bucket === 'working' ? 'Working' : 'Ready');
    const formatModelDisplay = (raw) => String(raw || 'Gemini Pro');
    ${fns}
    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      setLastSnap: (s) => { lastSnap = s; },
      setThreadOpen: (tid, open) => { threadOpenState.set(tid, open); },
      formatDuration,
      computeLiveDurationMs,
      formatDurationCreatedAt,
      buildThreadDurationTelemetry,
      renderThreadUsageRow,
      renderO2ThreadCard,
      refreshLiveThreadDurations,
    };
    `,
    sandbox,
  );

  return {
    appSource,
    cssSource,
    ...sandbox.api,
  };
}

function setupIsolatedEnv(t, prefix = 'pt-duration-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'project-threads');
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
  resetLsEndpointCache();
  resetModelConfigCache();
  resetStorePerfCaches();
  resetTranscriptCaches();

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetStorePerfCaches();
    resetTranscriptCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp handle cleanup errors
    }
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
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

function writeTranscriptFile(convId, steps, { corruptFull = false } = {}) {
  const txPath = getTranscriptPath(convId);
  const dir = join(txPath, '..');
  mkdirSync(dir, { recursive: true });
  writeFileSync(txPath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  if (corruptFull) {
    writeFileSync(join(dir, 'transcript_full.jsonl'), '{broken-json-must-not-be-read\n', 'utf8');
  }
  return txPath;
}

function startMockLsServer(t, { convStateById = new Map() } = {}) {
  let lsRequestCount = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      lsRequestCount += 1;
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const cid = String(payload.conversationId || '');
        const st = convStateById.get(cid) || {
          runState: 'RUN_STATE_IDLE',
          archived: false,
        };
        res.end(
          JSON.stringify({
            conversation: {
              id: cid,
              state: {
                runState: st.runState || 'RUN_STATE_IDLE',
                updateTime: st.updateTime || new Date().toISOString(),
              },
              annotations: { archived: Boolean(st.archived) },
            },
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        const cid = String(payload.conversationId || '');
        const prev = convStateById.get(cid) || {};
        if (typeof payload.annotations?.archived === 'boolean') {
          convStateById.set(cid, { ...prev, archived: payload.annotations.archived });
        }
        res.end(JSON.stringify({ ok: true }));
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

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-duration-test';
      resetLsEndpointCache();
      t.after(() => new Promise((r) => server.close(r)));
      resolveListen({
        getRequestCount: () => lsRequestCount,
        resetRequestCount: () => {
          lsRequestCount = 0;
        },
      });
    });
  });
}

test('extractTranscriptDuration: multi-turn active accumulation excludes inter-turn idle, never reads transcript_full, and caches by mtimeMs:size', (t) => {
  setupIsolatedEnv(t, 'pt-dur-multi-');
  const convId = 'conv-multi-turn-duration';
  const baseMs = Date.parse('2026-11-29T01:00:00.000Z');
  const iso = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

  // Turn 1: 0s -> 45s (45s active)
  // Idle gap: 45s -> 7245s (2 hours idle!)
  // Turn 2 (follow-up via agentapi + background task callback + low notice + subagent reply): 7245s -> 7320s (75s active)
  // Idle gap: 7320s -> 9120s (30m idle!)
  // Turn 3: 9120s -> 9150s (30s active)
  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      source: 'SYSTEM',
      content: '[Project Coordinator Standing Protocol] stay focused',
      created_at: iso(-120),
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: 'Implement telemetry duration',
      created_at: iso(0),
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: { Path: '/a.js' } }],
      created_at: iso(10),
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      content: '<truncated 2000 bytes>',
      truncated_fields: ['content'],
      created_at: iso(25),
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      content: 'Turn 1 done',
      tool_calls: [],
      created_at: iso(45),
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(7245)} sender=agentapi priority=MESSAGE_PRIORITY_HIGH content=请补充单测\n</SYSTEM_MESSAGE>`,
      created_at: iso(7245),
    },
    {
      step_index: 6,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(7280)} sender=${convId}/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      created_at: iso(7280),
    },
    {
      step_index: 7,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(7290)} sender=12bb1c49-0e11-4bc1-a0e9-1f7250c5ba85 priority=MESSAGE_PRIORITY_HIGH content=Subagent finished\n</SYSTEM_MESSAGE>`,
      created_at: iso(7290),
    },
    {
      step_index: 8,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(7295)} sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] Reminder\n</SYSTEM_MESSAGE>`,
      created_at: iso(7295),
    },
    {
      step_index: 9,
      type: 'PLANNER_RESPONSE',
      content: 'Turn 2 done',
      tool_calls: [],
      created_at: iso(7320),
    },
    {
      step_index: 10,
      type: 'USER_INPUT',
      content: 'Final check',
      timestamp: iso(9120),
    },
    {
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      content: 'Turn 3 done',
      tool_calls: [],
      timestamp: iso(9150),
    },
  ];

  const txPath = writeTranscriptFile(convId, steps, { corruptFull: true });

  const idleRes = extractTranscriptDuration(convId, {
    fallbackCreatedAt: iso(-300),
    fallbackCompletedAt: iso(20000),
    isRunning: false,
    nowMs: baseMs + 20000 * 1000,
  });

  // Total active = 45s + 75s + 30s = 150s; 2.5h inter-turn idle excluded!
  assert.deepEqual(idleRes, {
    totalMs: 150_000,
    completedMs: 150_000,
    currentTurnMs: 30_000,
    activeRunStartedAt: null,
    turns: 3,
    source: 'transcript',
  });
  assert.equal(getTranscriptCacheStats().fullTranscript, 0, 'Must NEVER read transcript_full.jsonl');
  assert.equal(getTranscriptCacheStats().duration, 1);

  // Append Turn 4 and verify live active turn tracking + cache invalidation on mtime/size change
  steps.push({
    step_index: 12,
    type: 'USER_INPUT',
    content: 'Run fourth turn',
    created_at: iso(12000),
  });
  writeFileSync(txPath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

  const runRes1 = extractTranscriptDuration(convId, {
    isRunning: true,
    nowMs: baseMs + 12018 * 1000,
  });
  assert.deepEqual(runRes1, {
    totalMs: 168_000,
    completedMs: 150_000,
    currentTurnMs: 18_000,
    activeRunStartedAt: baseMs + 12000 * 1000,
    turns: 4,
    source: 'transcript',
  });

  // Advancing nowMs without changing transcript file computes live progression from cached turns
  const laterNow = baseMs + 12042 * 1000;
  const runRes2 = extractTranscriptDuration(convId, {
    isRunning: true,
    nowMs: laterNow,
  });
  assert.equal(runRes2.completedMs, 150_000);
  assert.equal(runRes2.activeRunStartedAt, runRes1.activeRunStartedAt);
  assert.equal(
    runRes2.completedMs + Math.max(0, laterNow - runRes2.activeRunStartedAt),
    192_000,
  );
  assert.equal(runRes2.totalMs, 192_000);
  assert.equal(getTranscriptCacheStats().fullTranscript, 0);
});

test('extractTranscriptDuration: single-turn live progression, missing/timestamp-less fallbacks, single timestamp, and clock skew protection', (t) => {
  setupIsolatedEnv(t, 'pt-dur-edge-');
  const baseMs = Date.parse('2026-11-29T02:00:00.000Z');
  const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

  // 1. Single-turn running thread (only USER_INPUT so far)
  const singleConv = 'conv-single-running';
  writeTranscriptFile(singleConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Start', created_at: iso(0) },
  ]);
  const singleRunning = extractTranscriptDuration(singleConv, {
    isRunning: true,
    nowMs: baseMs + 9500,
  });
  assert.deepEqual(singleRunning, {
    totalMs: 9500,
    completedMs: 0,
    currentTurnMs: 9500,
    activeRunStartedAt: baseMs,
    turns: 1,
    source: 'transcript',
  });

  // 2. Single-timestamp transcript when idle -> safe 0ms, no NaN
  const singleIdle = extractTranscriptDuration(singleConv, {
    isRunning: false,
    nowMs: baseMs + 9500,
  });
  assert.deepEqual(singleIdle, {
    totalMs: 0,
    completedMs: 0,
    currentTurnMs: 0,
    activeRunStartedAt: null,
    turns: 1,
    source: 'transcript',
  });

  // 3. Missing transcript -> graceful fallback to createdAt -> nowMs / lastCompletedAt
  const missingConv = 'conv-missing-tx';
  const missingRunning = extractTranscriptDuration(missingConv, {
    fallbackCreatedAt: iso(10),
    isRunning: true,
    nowMs: baseMs + 35_000,
  });
  assert.deepEqual(missingRunning, {
    totalMs: 25_000,
    completedMs: 0,
    currentTurnMs: 25_000,
    activeRunStartedAt: baseMs + 10_000,
    turns: 1,
    source: 'fallback',
  });

  const missingCompleted = extractTranscriptDuration(missingConv, {
    fallbackCreatedAt: iso(10),
    fallbackCompletedAt: iso(70),
    isRunning: false,
    nowMs: baseMs + 999_000,
  });
  assert.deepEqual(missingCompleted, {
    totalMs: 60_000,
    completedMs: 60_000,
    currentTurnMs: 60_000,
    activeRunStartedAt: null,
    turns: 1,
    source: 'fallback',
  });

  // 4. Transcript without timestamps -> graceful fallback
  const noTsConv = 'conv-no-timestamps';
  writeTranscriptFile(noTsConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Hi' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done', tool_calls: [] },
  ]);
  const noTsRes = extractTranscriptDuration(noTsConv, {
    fallbackCreatedAt: iso(0),
    fallbackCompletedAt: iso(42),
    isRunning: false,
  });
  assert.deepEqual(noTsRes, {
    totalMs: 42_000,
    completedMs: 42_000,
    currentTurnMs: 42_000,
    activeRunStartedAt: null,
    turns: 1,
    source: 'fallback',
  });

  // 5. Missing transcript + only fallbackCreatedAt (no completedAt, not running) -> 0ms
  const singleFallback = extractTranscriptDuration('conv-single-fallback', {
    fallbackCreatedAt: iso(0),
    isRunning: false,
  });
  assert.equal(singleFallback.totalMs, 0);
  assert.equal(Number.isNaN(singleFallback.totalMs), false);

  // 6. Clock skew protection (backward timestamps & nowMs < startMs)
  const skewConv = 'conv-clock-skew';
  writeTranscriptFile(skewConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Task', created_at: iso(100) },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Skewed', tool_calls: [], created_at: iso(80) },
  ]);
  const skewIdle = extractTranscriptDuration(skewConv, { isRunning: false });
  assert.equal(skewIdle.totalMs, 0);
  assert.equal(skewIdle.currentTurnMs, 0);

  const skewRunning = extractTranscriptDuration(skewConv, {
    isRunning: true,
    nowMs: baseMs + 50_000,
  });
  assert.equal(skewRunning.totalMs, 0);
  assert.equal(skewRunning.currentTurnMs, 0);

  const skewFallback = extractTranscriptDuration('conv-skew-fb', {
    fallbackCreatedAt: iso(200),
    fallbackCompletedAt: iso(100),
    isRunning: false,
  });
  assert.equal(skewFallback.totalMs, 0);
  assert.equal(Number.isNaN(skewFallback.totalMs), false);
});

test('archiveThread seals frozen duration snapshot and syncThreads returns it with zero disk reads & zero LS RPC', async (t) => {
  const { tempRoot } = setupIsolatedEnv(t, 'pt-dur-archive-');
  const repoDir = join(tempRoot, 'repo-dur');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  const convId = 'conv-archive-dur-001';
  const baseMs = Date.parse('2026-11-29T03:00:00.000Z');
  const iso = (sec) => new Date(baseMs + sec * 1000).toISOString();

  const txPath = writeTranscriptFile(
    convId,
    [
      { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: iso(0) },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done 1', tool_calls: [], created_at: iso(35) },
      { step_index: 2, type: 'USER_INPUT', content: 'Turn 2', created_at: iso(3635) },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'Done 2', tool_calls: [], created_at: iso(3660) },
    ],
    { corruptFull: true },
  );

  const convStateById = new Map([
    [convId, { runState: 'RUN_STATE_IDLE', archived: false, updateTime: iso(3660) }],
  ]);
  const lsMock = await startMockLsServer(t, { convStateById });

  const reg = loadRegistry();
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: convId,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    title: 'Duration archive test',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: iso(0),
    updatedAt: iso(3660),
    lastCompletedAt: iso(3660),
  };
  saveRegistry(reg);

  const activeSnap = await syncThreads({ workspacePath: repoDir, includeArchived: true });
  assert.equal(activeSnap.threads.length, 1);
  assert.deepEqual(activeSnap.threads[0].duration, {
    totalMs: 60_000,
    completedMs: 60_000,
    currentTurnMs: 25_000,
    activeRunStartedAt: null,
    turns: 2,
    source: 'transcript',
  });
  assert.equal(getTranscriptCacheStats().fullTranscript, 0);

  // Archive thread -> seals terminal duration snapshot with activeRunStartedAt: null
  const archRes = await archiveThread('thr-001', {
    workspacePath: repoDir,
    removeWorktree: false,
  });
  assert.equal(archRes.ok, true);
  assert.deepEqual(archRes.thread.duration, {
    totalMs: 60_000,
    completedMs: 60_000,
    currentTurnMs: 25_000,
    activeRunStartedAt: null,
    turns: 2,
    source: 'transcript',
  });
  assert.equal(getTranscriptCacheStats().fullTranscript, 0);

  // Physically delete transcript.jsonl, clear ALL in-memory caches, and reset LS request counter
  unlinkSync(txPath);
  resetTranscriptCaches();
  resetStorePerfCaches();
  lsMock.resetRequestCount();

  // syncThreads with includeArchived: true must return frozen snapshot with ZERO disk reads & ZERO LS RPC
  const archivedSnap = await syncThreads({ workspacePath: repoDir, includeArchived: true });
  assert.equal(archivedSnap.threads.length, 1);
  assert.deepEqual(archivedSnap.threads[0].duration, {
    totalMs: 60_000,
    completedMs: 60_000,
    currentTurnMs: 25_000,
    activeRunStartedAt: null,
    turns: 2,
    source: 'transcript',
  });
  assert.equal(lsMock.getRequestCount(), 0, 'Archived threads must trigger zero LS RPCs');
  assert.equal(getTranscriptCacheStats().duration, 0, 'Archived threads must trigger zero transcript reads');
  assert.equal(getTranscriptCacheStats().fullTranscript, 0);

  // Archiving a thread that was still running clears activeRunStartedAt and keeps frozen snapshot
  const runningConvId = 'conv-archive-running-002';
  writeTranscriptFile(runningConvId, [
    { step_index: 0, type: 'USER_INPUT', content: 'Running task', created_at: iso(0) },
  ]);
  convStateById.set(runningConvId, { runState: 'RUN_STATE_RUNNING', archived: false });
  const reg2 = loadRegistry();
  reg2.threads['thr-002'] = {
    threadId: 'thr-002',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: runningConvId,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    title: 'Running archive test',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    createdAt: iso(0),
    updatedAt: iso(0),
    duration: {
      totalMs: 15_000,
      completedMs: 0,
      currentTurnMs: 15_000,
      activeRunStartedAt: baseMs,
      turns: 1,
      source: 'transcript',
    },
  };
  saveRegistry(reg2);

  const archRunning = await archiveThread('thr-002', {
    workspacePath: repoDir,
    removeWorktree: false,
  });
  assert.equal(archRunning.ok, true);
  assert.equal(archRunning.thread.duration.activeRunStartedAt, null);
  assert.equal(archRunning.thread.duration.completedMs, archRunning.thread.duration.totalMs);
  assert.ok(archRunning.thread.duration.totalMs >= 0);
});

test('formatDuration handles all boundary tiers and computeLiveDurationMs computes live/idle/archived safely', () => {
  const { formatDuration, computeLiveDurationMs } = loadUiDurationHelpers();

  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(500), '<1s');
  assert.equal(formatDuration(999), '<1s');
  assert.equal(formatDuration(1000), '1s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(59_000), '59s');
  assert.equal(formatDuration(60_000), '1m');
  assert.equal(formatDuration(222_000), '3m 42s');
  assert.equal(formatDuration(3_600_000), '1h');
  assert.equal(formatDuration(3_900_000), '1h 5m');
  assert.equal(formatDuration(4_320_000), '1h 12m');
  assert.equal(formatDuration(-1), '0s');
  assert.equal(formatDuration(-85_000), '0s');
  assert.equal(formatDuration(NaN), '0s');
  assert.equal(formatDuration(Infinity), '0s');
  assert.equal(formatDuration(null), '0s');
  assert.equal(formatDuration(undefined), '0s');

  const startMs = Date.parse('2026-11-29T04:00:00.000Z');
  // Live running thread advances with nowMs
  assert.equal(
    computeLiveDurationMs(
      {
        bucket: 'working',
        runState: 'RUN_STATE_RUNNING',
        duration: {
          totalMs: 60_000,
          completedMs: 50_000,
          currentTurnMs: 10_000,
          activeRunStartedAt: startMs,
          turns: 2,
        },
      },
      startMs + 25_000,
    ),
    75_000,
  );

  // Archived thread stays frozen even if stale activeRunStartedAt were present
  assert.equal(
    computeLiveDurationMs(
      {
        archived: true,
        bucket: 'archived',
        duration: {
          totalMs: 60_000,
          completedMs: 60_000,
          currentTurnMs: 10_000,
          activeRunStartedAt: startMs,
          turns: 2,
        },
      },
      startMs + 500_000,
    ),
    60_000,
  );

  // Thread missing duration falls back to createdAt while running
  assert.equal(
    computeLiveDurationMs(
      {
        bucket: 'working',
        runState: 'RUN_STATE_RUNNING',
        createdAt: new Date(startMs).toISOString(),
      },
      startMs + 14_000,
    ),
    14_000,
  );

  // Thread with neither duration nor createdAt returns null
  assert.equal(computeLiveDurationMs({}), null);
});

test('renderO2ThreadCard & renderThreadUsageRow: with/without usage, 3-locale I18N, tooltips, live DOM refresh, CSS & hygiene checks', () => {
  const createdAt = '2026-11-29T04:00:00.000Z';
  const activeStartMs = Date.parse('2026-11-29T04:10:00.000Z');

  // Mock minimal DOM for refreshLiveThreadDurations in-place update check
  const valEl = { textContent: '15s' };
  const classes = new Set(['o2-usage-item', 'o2-usage-duration', 'is-running']);
  const durEl = {
    title: '',
    classList: {
      toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
      contains: (cls) => classes.has(cls),
    },
    getAttribute: (attr) => (attr === 'data-duration-thread' ? 'thr-live-1' : ''),
    querySelector: (sel) => (sel === '.o2-usage-val' ? valEl : null),
  };
  const cardsEl = {
    querySelectorAll: (sel) => (sel === '.o2-usage-duration[data-duration-thread]' ? [durEl] : []),
  };

  const {
    appSource,
    cssSource,
    I18N,
    setLocale,
    setLastSnap,
    setThreadOpen,
    renderThreadUsageRow,
    renderO2ThreadCard,
    refreshLiveThreadDurations,
  } = loadUiDurationHelpers({ domById: new Map([['threads-cards', cardsEl]]) });

  // 1. Thread WITH usage + multi-turn running duration across 3 locales
  const threadWithUsage = {
    threadId: 'thr-live-1',
    localId: 'thr-001',
    title: 'Implement telemetry',
    bucket: 'working',
    runState: 'RUN_STATE_RUNNING',
    createdAt,
    updatedAt: '2026-11-29T04:10:15.000Z',
    usage: {
      totalTokens: 820_000,
      inputTokens: 120_000,
      outputTokens: 20_000,
      cacheReadTokens: 680_000,
      contextTokens: 114_000,
      compactLimit: 512_000,
      compactPercent: 22,
      compactCount: 1,
    },
    duration: {
      totalMs: 222_000,
      completedMs: 180_000,
      currentTurnMs: 42_000,
      activeRunStartedAt: activeStartMs,
      turns: 3,
      source: 'transcript',
    },
  };
  setThreadOpen('thr-live-1', true);

  setLocale('zh-CN');
  const zhCard = renderO2ThreadCard(threadWithUsage);
  const zhRow = renderThreadUsageRow(threadWithUsage, activeStartMs + 42_000);
  assert.match(zhCard, /o2-th-usage/);
  assert.match(zhRow, /o2-usage-item o2-usage-duration is-running/);
  assert.match(zhRow, />耗时<\/span><b class="o2-usage-val tabular">3m 42s<\/b>/);
  assert.match(zhRow, /累计 3m 42s \| 本轮 42s \| 共 3 轮 \| 创建于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.equal(zhCard.includes('\u00b7'), false, 'zh-CN card must not include U+00B7');

  setLocale('zh-TW');
  const twRow = renderThreadUsageRow(threadWithUsage, activeStartMs + 42_000);
  assert.match(twRow, />耗時<\/span><b class="o2-usage-val tabular">3m 42s<\/b>/);
  assert.match(twRow, /累計 3m 42s \| 本輪 42s \| 共 3 輪 \| 建立於 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.equal(twRow.includes('\u00b7'), false, 'zh-TW row must not include U+00B7');

  setLocale('en');
  const enRow = renderThreadUsageRow(threadWithUsage, activeStartMs + 42_000);
  assert.match(enRow, />Runtime<\/span><b class="o2-usage-val tabular">3m 42s<\/b>/);
  assert.match(enRow, /Total 3m 42s \| Current turn 42s \| 3 turns \| Created \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.equal(enRow.includes('\u00b7'), false, 'en row must not include U+00B7');

  // 2. Thread WITHOUT usage (cold start) still renders .o2-th-usage cleanly with ONLY duration item
  setLocale('zh-CN');
  const coldCreatedMs = Date.now() - 400;
  const coldThread = {
    threadId: 'thr-cold-2',
    localId: 'thr-002',
    title: 'Fresh worker',
    bucket: 'working',
    runState: 'RUN_STATE_RUNNING',
    createdAt: new Date(coldCreatedMs).toISOString(),
    updatedAt: new Date(coldCreatedMs).toISOString(),
    duration: {
      totalMs: 400,
      completedMs: 0,
      currentTurnMs: 400,
      activeRunStartedAt: coldCreatedMs,
      turns: 1,
      source: 'fallback',
    },
  };
  setThreadOpen('thr-cold-2', true);
  const coldCard = renderO2ThreadCard(coldThread);
  assert.match(coldCard, /<div class="o2-th-usage"><span class="o2-usage-item o2-usage-duration is-running"/);
  assert.equal(coldCard.includes('o2-usage-tokens'), false, 'Cold thread without usage must not render Tokens');
  assert.equal(coldCard.includes('o2-usage-pill'), false, 'Cold thread without usage must not render compacts pill');
  assert.equal(coldCard.includes('\u00b7'), false);

  // 3. In-place live refresh updates text & tooltip without recreating DOM
  setLastSnap({ threads: [threadWithUsage] });
  refreshLiveThreadDurations(activeStartMs + 65_000);
  assert.equal(valEl.textContent, '4m 5s');
  assert.match(durEl.title, /累计 4m 5s \| 本轮 1m 5s \| 共 3 轮/);
  assert.equal(durEl.classList.contains('is-running'), true);

  // 4. Static checks: 3-locale I18N keys, zero U+00B7, zero native dialogs, CSS rules, unchanged API rev 9, strict LF
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    assert.ok(I18N[loc].usageDurationLabel, `Missing usageDurationLabel in ${loc}`);
    assert.equal(typeof I18N[loc].usageDurationTip, 'function', `Missing usageDurationTip in ${loc}`);
    assert.equal(I18N[loc].usageDurationLabel.includes('\u00b7'), false);
    const sampleTip = I18N[loc].usageDurationTip({
      total: '1m',
      turn: '20s',
      turns: 2,
      created: '2026-11-29 12:00:00',
    });
    assert.equal(sampleTip.includes('\u00b7'), false);
  }

  assert.match(cssSource, /\.o2-th-usage\s*\{[^}]*flex-wrap:\s*wrap;[^}]*font-variant-numeric:\s*tabular-nums;/s);
  assert.match(cssSource, /\.o2-usage-item\s*\+\s*\.o2-usage-item::before,\s*\n\.o2-usage-pill\s*\+\s*\.o2-usage-item::before\s*\{/s);
  assert.match(cssSource, /\.o2-usage-item\.o2-usage-duration\.is-running\s+\.o2-usage-val\s*\{/);
  assert.match(cssSource, /:root\[data-theme="light"\]\s+\.o2-usage-item\.o2-usage-duration\.is-running\s+\.o2-usage-val\s*\{/);
  assert.match(cssSource, /@media\s*\(max-width:\s*400px\)\s*\{[^}]*\.o2-usage-pill\s*\+\s*\.o2-usage-item::before/s);

  assert.equal(/\bwindow\.(?:confirm|alert|prompt)\s*\(/.test(appSource), false);
  const mainSource = readFileSync(MAIN_MJS_PATH, 'utf8');
  assert.match(mainSource, /const SERVER_API_REVISION\s*=\s*9;/);
  assert.equal(appSource.includes('\u00b7'), false, 'sidecars/threads/app.js must contain zero U+00B7');
  assert.equal(cssSource.includes('\u00b7'), false, 'sidecars/threads/theme.css must contain zero U+00B7');

  const transcriptSource = readFileSync(new URL('../lib/transcript.mjs', import.meta.url), 'utf8');
  const storeSource = readFileSync(new URL('../lib/store.mjs', import.meta.url), 'utf8');
  assert.equal(transcriptSource.includes('\r\n'), false, 'lib/transcript.mjs must strictly use LF');
  assert.equal(storeSource.includes('\r\n'), false, 'lib/store.mjs must strictly use LF');
  assert.equal(transcriptSource.includes('\u00b7'), false, 'lib/transcript.mjs must contain zero U+00B7');
  assert.equal(storeSource.includes('\u00b7'), false, 'lib/store.mjs must contain zero U+00B7');
});
