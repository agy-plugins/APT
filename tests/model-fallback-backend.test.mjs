import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  claimInFlightLockInDb,
  CURRENT_SCHEMA_VERSION,
  openStoreDb,
  queryThreadById,
  updateThreadFieldsOptimistic,
} from '../lib/db.mjs';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { peekClaudeLiveActivity, resetClaudeEventsCache } from '../lib/engines/claude-events.mjs';
import { resetCodexProbeCache } from '../lib/engines/codex-client.mjs';
import { peekCodexLiveActivity, resetCodexEventsCache } from '../lib/engines/codex-events.mjs';
import {
  buildDispatchFallbackChain,
  classifyFallbackError,
  computeFallbackCandidateKey,
  FALLBACK_FAST_FAIL_WINDOW_MS,
  formatFallbackSummary,
  mergeFallbacksPatch,
  normalizeFallbacksConfig,
  normClaudeSlug,
  resolveEffectiveFallbacks,
  validateFallbacksPatchInput,
} from '../lib/fallback.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  dispatchThread,
  getEffectiveSettings,
  loadRegistry,
  loadSettings,
  maybeExecuteAsyncFirstTurnFallback,
  normalizeKey,
  saveRegistry,
  saveSettings,
  saveSettingsWithFastResponse,
  sendThreadMessage,
  syncThreads,
} from '../lib/store.mjs';
import { peekLiveActivity, resetTranscriptCaches } from '../lib/transcript.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function setupIsolatedEnv(t, prefix = 'pt-fb-backend-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const claudeDir = join(tempRoot, '.claude');
  const codexHome = join(tempRoot, '.codex');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
  ];
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.CODEX_HOME = codexHome;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  const agentApiLogPath = join(tempRoot, 'agentapi-calls.jsonl');
  const agentApiJs = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    agentApiJs,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(agentApiLogPath)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n', 'utf8');
`,
    'utf8',
  );
  let agentApiExe = '';
  if (process.platform === 'win32') {
    agentApiExe = join(tempRoot, 'agentapi.cmd');
    writeFileSync(agentApiExe, `@echo off\r\n"${process.execPath}" "${agentApiJs}" %*\r\n`, 'utf8');
  } else {
    agentApiExe = join(tempRoot, 'agentapi.sh');
    writeFileSync(agentApiExe, `#!/bin/sh\nexec "${process.execPath}" "${agentApiJs}" "$@"\n`, 'utf8');
    chmodSync(agentApiExe, 0o755);
  }
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApiExe;

  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetClaudeProbeCache();
  resetClaudeEventsCache();
  resetCodexProbeCache();
  resetCodexEventsCache();

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetClaudeProbeCache();
    resetClaudeEventsCache();
    resetCodexProbeCache();
    resetCodexEventsCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, claudeDir, codexHome, agentApiLogPath };
}

function initGitRepo(repoDir, branch = 'dev') {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

function startMockLsServer(t, { models = [], onCreateConversation = null, onSendMessage = null, transcripts = new Map() } = {}) {
  const callbacks = [];
  const convStates = new Map();
  const deletedConvIds = [];
  const archivedConvIds = [];
  let nextId = 1;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const path = req.url || '';
    res.setHeader('Content-Type', 'application/json');

    if (path.endsWith('GetCascadeModelConfigData')) {
      res.end(
        JSON.stringify({
          clientModelConfigs: models,
          clientModelSorts: [],
        }),
      );
      return;
    }
    if (path.endsWith('CreateConversation')) {
      if (onCreateConversation) {
        const custom = await onCreateConversation(body, res);
        if (res.writableEnded) return;
        if (custom) {
          convStates.set(custom.id, { id: custom.id, state: { runState: 'RUN_STATE_RUNNING' } });
          res.end(JSON.stringify(custom));
          return;
        }
      }
      const id = `conv-agy-${nextId++}`;
      convStates.set(id, { id, state: { runState: 'RUN_STATE_RUNNING' } });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } }, cascadeId: id }));
      return;
    }
    if (path.endsWith('SendUserCascadeMessage')) {
      if (onSendMessage) {
        const custom = await onSendMessage(body, res);
        if (res.writableEnded) return;
        if (custom !== undefined) {
          res.end(JSON.stringify(custom));
          return;
        }
      }
      callbacks.push(body);
      res.end(JSON.stringify({}));
      return;
    }
    if (path.endsWith('GetConversation')) {
      const id = body.cascadeId || '';
      const st = convStates.get(id) || { id, state: { runState: 'RUN_STATE_IDLE' }, annotations: {} };
      res.end(JSON.stringify({ conversation: st }));
      return;
    }
    if (path.endsWith('DeleteConversation') || path.endsWith('DeleteCascadeTrajectory')) {
      deletedConvIds.push(body.conversationId || body.cascadeId || '');
      res.end(JSON.stringify({}));
      return;
    }
    if (path.endsWith('UpdateConversation')) {
      if (body.archived === true && body.cascadeId) {
        archivedConvIds.push(body.cascadeId);
      }
      res.end(JSON.stringify({}));
      return;
    }
    if (path.endsWith('ListConversations') || path.endsWith('GetAllCascadeTrajectories')) {
      res.end(JSON.stringify({ trajectorySummaries: {} }));
      return;
    }
    res.end(JSON.stringify({}));
  });

  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-token';
      resetLsEndpointCache();
      resetModelConfigCache();
      t.after(() => server.close());
      resolveStart({ baseUrl, server, callbacks, convStates, deletedConvIds, archivedConvIds, transcripts });
    });
  });
}

function makeFakeCodexDeps({
  found = true,
  failDispatchWith = null,
  turn1Events = null,
  delayMs = 20,
  manualExit = false,
  pendingExits = null,
  exitCode = 0,
  dispatchedCalls = [],
  killedPids = [],
  onSpawn = null,
} = {}) {
  let pidCounter = 91000;
  return {
    resolveCodexExecutable: () => ({
      found,
      binaryPath: found ? '/mock/codex' : '',
      source: 'configured',
      spawnTarget: found ? { command: '/mock/codex', prefixArgs: [], resolvedType: 'native' } : null,
    }),
    spawnCodexTurn: ({ args, cwd, promptText, eventsFilePath, onExit }) => {
      pidCounter += 1;
      const callIdx = dispatchedCalls.length;
      dispatchedCalls.push({ args: [...args], cwd, promptText, eventsFilePath, callIdx });
      if (failDispatchWith) {
        const err =
          typeof failDispatchWith === 'function' ? failDispatchWith(callIdx) : failDispatchWith;
        if (err) throw err;
      }
      if (onSpawn) {
        onSpawn({ callIdx, pid: pidCounter, cwd, promptText, eventsFilePath, onExit });
      }
      const evList =
        typeof turn1Events === 'function' ? turn1Events(callIdx) : turn1Events;
      const code = typeof exitCode === 'function' ? exitCode(callIdx) : exitCode;
      const finish = (overrideCode = code) => {
        if (Array.isArray(evList) && evList.length > 0 && existsSync(eventsFilePath)) {
          const lines = evList.map((e) => JSON.stringify(e)).join('\n') + '\n';
          writeFileSync(eventsFilePath, readFileSync(eventsFilePath, 'utf8') + lines, 'utf8');
        }
        onExit({ code: overrideCode, signal: '' });
      };
      if (manualExit && Array.isArray(pendingExits)) {
        pendingExits.push(finish);
      } else {
        setTimeout(() => finish(), delayMs);
      }
      return { pid: pidCounter, pidStartedAt: new Date().toISOString(), spawnCommand: 'mock-codex' };
    },
    isPidAlive: () => false,
    killCodexProcessTree: async (pid) => {
      killedPids.push(pid);
      return { killed: true };
    },
  };
}

function makeFakeClaudeDeps({
  found = true,
  sshFound = true,
  failDispatchWith = null,
  turn1Events = null,
  delayMs = 20,
  manualExit = false,
  pendingExits = null,
  exitCode = 0,
  dispatchedCalls = [],
  killedPids = [],
  onSpawn = null,
} = {}) {
  let pidCounter = 92000;
  return {
    resolveClaudeExecutable: () => ({
      found,
      binaryPath: found ? '/mock/claude' : '',
      source: 'configured',
      spawnTarget: found ? { command: '/mock/claude', prefixArgs: [], resolvedType: 'native' } : null,
    }),
    resolveSshExecutable: () => ({
      found: sshFound,
      binaryPath: sshFound ? '/mock/ssh' : '',
      source: 'configured',
      spawnTarget: sshFound ? { command: '/mock/ssh', prefixArgs: [], resolvedType: 'native' } : null,
    }),
    spawnClaudeTurn: ({ args, cwd, promptText, eventsFilePath, onExit }) => {
      pidCounter += 1;
      const callIdx = dispatchedCalls.length;
      dispatchedCalls.push({ args: [...args], cwd, promptText, eventsFilePath, callIdx });
      if (failDispatchWith) {
        const err =
          typeof failDispatchWith === 'function' ? failDispatchWith(callIdx) : failDispatchWith;
        if (err) throw err;
      }
      if (onSpawn) {
        onSpawn({ callIdx, pid: pidCounter, cwd, promptText, eventsFilePath, onExit });
      }
      const evList =
        typeof turn1Events === 'function' ? turn1Events(callIdx) : turn1Events;
      const code = typeof exitCode === 'function' ? exitCode(callIdx) : exitCode;
      const finish = (overrideCode = code) => {
        if (Array.isArray(evList) && evList.length > 0 && existsSync(eventsFilePath)) {
          const lines = evList.map((e) => JSON.stringify(e)).join('\n') + '\n';
          writeFileSync(eventsFilePath, readFileSync(eventsFilePath, 'utf8') + lines, 'utf8');
        }
        onExit({ code: overrideCode, signal: '' });
      };
      if (manualExit && Array.isArray(pendingExits)) {
        pendingExits.push(finish);
      } else {
        setTimeout(() => finish(), delayMs);
      }
      return { pid: pidCounter, pidStartedAt: new Date().toISOString(), spawnCommand: 'mock-claude' };
    },
    isPidAlive: () => false,
    killRemoteClaudeProcess: async (_host, pid) => {
      killedPids.push(pid);
      return { ok: true, killed: true, status: 'killed' };
    },
    killClaudeProcessTree: async (pid) => {
      killedPids.push(pid);
      return { killed: true };
    },
  };
}

test('Static invariants: version-drift watches lib/fallback.mjs (41 files), zero U+00B7, zero schema bump', () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 2);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 41);
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/fallback.mjs'));
  const fbSrc = readFileSync(join(REPO_ROOT, 'lib', 'fallback.mjs'), 'utf8');
  assert.equal(fbSrc.includes('\u00b7'), false);
  assert.equal(fbSrc.includes('\r'), false);
});

test('Settings three-state symmetry, disk omission when all null, strict 400 validation & section reset isolation', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-fb-settings-');
  const settingsFile = join(env.stateDir, 'settings.json');
  const repoDir = join(env.tempRoot, 'repo-fb');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  // 1. Default normalized has 4 null slots, omitted on disk
  saveSettings({ scope: 'global', watchdog: { enabled: true } });
  const rawEmpty = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal('fallbacks' in rawEmpty, false, 'Empty 4-slot fallbacks must be omitted on disk');

  // 2. Global three-state simplification + AGY label canonicalization
  await startMockLsServer(t, {
    models: [
      {
        modelId: 'gemini-2.5-flash',
        modelOrAlias: { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH' },
        label: 'Gemini 2.5 Flash',
        isRecommended: true,
      },
    ],
  });

  const saveRes1 = await saveSettingsWithFastResponse({
    scope: 'global',
    workspaceKey: key,
    fallbacks: {
      modes: {
        worktree: { engine: 'codex', model: 'gpt-5.4', effort: 'XHIGH' },
        readonly: { engine: 'antigravity', model: 'Gemini 2.5 Flash', effort: 'high' },
        review: { engine: 'off' },
      },
      global: { engine: 'claude', model: 'claude-sonnet-4-6', effort: 'MAX' },
    },
  });
  assert.equal(saveRes1.ok, true);
  assert.deepEqual(saveRes1.settings.fallbacks, {
    modes: {
      worktree: { engine: 'codex', model: 'gpt-5.4', effort: 'xhigh' },
      readonly: { engine: 'antigravity', model: 'gemini-2.5-flash', effort: '' },
      review: null,
    },
    global: { engine: 'claude', model: 'claude-sonnet-4-6', effort: 'max' },
  });
  assert.equal(saveRes1.settings.labels['gemini-2.5-flash'], 'Gemini 2.5 Flash');
  assert.equal(saveRes1.effective.hasFallbacksProjectOverride, false);
  assert.deepEqual(saveRes1.effective.fallbacks.modes.worktree, {
    engine: 'codex',
    model: 'gpt-5.4',
    effort: 'xhigh',
  });
  assert.equal(saveRes1.effective.fallbacks.sources.modes.worktree, 'global');

  // 3. Project three-state: inherit deletes key, none blocks global, concrete replaces whole slot
  const saveResProj = await saveSettingsWithFastResponse({
    scope: 'project',
    workspaceKey: key,
    fallbacks: {
      modes: {
        worktree: { engine: 'none' },
        review: { engine: 'claude', model: 'haiku', effort: 'low' },
      },
      global: { engine: 'antigravity', model: 'pro' },
    },
  });
  assert.equal(saveResProj.ok, true);
  assert.equal(saveResProj.effective.hasFallbacksProjectOverride, true);
  assert.equal(saveResProj.effective.fallbacks.modes.worktree, null);
  assert.equal(saveResProj.effective.fallbacks.sources.modes.worktree, 'project_disabled');
  assert.deepEqual(saveResProj.effective.fallbacks.modes.readonly, {
    engine: 'antigravity',
    model: 'gemini-2.5-flash',
    effort: '',
  });
  assert.equal(saveResProj.effective.fallbacks.sources.modes.readonly, 'global');
  assert.deepEqual(saveResProj.effective.fallbacks.modes.review, {
    engine: 'claude',
    model: 'haiku',
    effort: 'low',
  });
  assert.deepEqual(saveResProj.effective.fallbacks.global, {
    engine: 'antigravity',
    model: 'pro',
    effort: '',
  });

  // Deleting project override via { engine: 'inherit' } restores global inheritance
  const saveResProj2 = await saveSettingsWithFastResponse({
    scope: 'project',
    workspaceKey: key,
    fallbacks: {
      modes: { worktree: { engine: 'inherit' } },
      global: null,
    },
  });
  assert.equal(saveResProj2.ok, true);
  assert.equal(saveResProj2.effective.fallbacks.sources.modes.worktree, 'global');
  assert.equal(saveResProj2.effective.fallbacks.sources.global, 'global');
  assert.equal(saveResProj2.effective.fallbacks.sources.modes.review, 'project');

  // Whole-slot replacement (no half-inheritance across engines)
  const replaced = mergeFallbacksPatch(
    { modes: { worktree: { engine: 'codex', model: 'gpt-5.4', effort: 'xhigh' } }, global: null },
    { modes: { worktree: { engine: 'claude', model: 'sonnet', effort: 'medium' } } },
    { isProjectOverride: false },
  );
  assert.deepEqual(replaced.modes.worktree, { engine: 'claude', model: 'sonnet', effort: 'medium' });

  // 4. Strict 400 rejections must NEVER clobber existing fallbacks
  const badPayloads = [
    '{bad-json',
    [],
    123,
    { extraKey: 1 },
    { modes: { unknownMode: null } },
    { modes: { worktree: { engine: 'codex', model: 'gpt-5.4', extraField: 1 } } },
    { modes: { worktree: { model: 'gpt-5.4' } } }, // missing engine
    { modes: { worktree: { engine: 'inherit' } } }, // inherit not valid on global
    { modes: { worktree: { engine: 'codex', model: 'MODEL_PLACEHOLDER_M37' } } },
    { modes: { worktree: { engine: 'claude', model: 'pro' } } },
    { modes: { worktree: { engine: 'claude', model: 'max' } } },
    { modes: { worktree: { engine: 'antigravity', model: 'max' } } },
    { modes: { worktree: { engine: 'claude', effort: 'minimal' } } },
    { modes: { worktree: { engine: 'codex', effort: 'turbo' } } },
  ];
  for (const badFb of badPayloads) {
    const resBad = await saveSettingsWithFastResponse({
      scope: 'global',
      fallbacks: badFb,
    });
    assert.equal(resBad.ok, false, `Expected failure for ${JSON.stringify(badFb)}`);
    assert.equal(resBad.statusCode, 400);
    assert.equal(resBad.errorCode, 'invalid_request');
  }
  // P2-7: normClaudeSlug rejects CLAUDE_EFFORT_SET tokens including 'max'
  assert.equal(normClaudeSlug('max'), '');
  assert.equal(normClaudeSlug('XHIGH'), '');
  // P2-6: resolveEffectiveFallbacks normalizes file:// URI & Windows \\?\ prefixes
  const uriEff = resolveEffectiveFallbacks(loadSettings(), pathToFileURL(repoDir).href, '');
  assert.equal(uriEff.hasProjectOverride, true);
  assert.deepEqual(uriEff.modes.review, { engine: 'claude', model: 'haiku', effort: 'low' });
  const winExtendedPath = `\\\\?\\${repoDir.replace(/\//g, '\\')}`;
  const extendedEff = resolveEffectiveFallbacks(loadSettings(), winExtendedPath, '');
  assert.equal(extendedEff.hasProjectOverride, true);
  assert.deepEqual(extendedEff.modes.review, { engine: 'claude', model: 'haiku', effort: 'low' });
  // Verify existing global config is completely preserved after rejected patches
  const afterRejected = loadSettings();
  assert.equal(afterRejected.fallbacks.modes.worktree.model, 'gpt-5.4');
  assert.equal(afterRejected.fallbacks.global.model, 'claude-sonnet-4-6');

  // 5. Reset section scoping: unrelated sections preserve fallbacks; section='models' resets them
  saveSettings({ scope: 'global', reset: true, section: 'watchdog' });
  assert.equal(loadSettings().fallbacks.modes.worktree.model, 'gpt-5.4');
  saveSettings({ scope: 'global', reset: true, section: 'codex_runtime' });
  assert.equal(loadSettings().fallbacks.modes.worktree.model, 'gpt-5.4');
  saveSettings({ scope: 'project', workspaceKey: key, reset: true, section: 'watchdog' });
  assert.equal(loadSettings().projects[key].fallbacks.modes.review.model, 'haiku');

  saveSettings({ scope: 'project', workspaceKey: key, reset: true, section: 'models' });
  assert.equal(Boolean(loadSettings().projects[key]?.fallbacks), false);
  saveSettings({ scope: 'global', reset: true, section: 'models' });
  assert.equal(loadSettings().fallbacks.modes.worktree, null);
  assert.equal(loadSettings().fallbacks.global, null);
  const rawAfterModelReset = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal('fallbacks' in rawAfterModelReset, false);
});

test('Chain builder, dedup keys (including same-engine model switch), and explicit override boundaries', () => {
  const eff = resolveEffectiveFallbacks({
    fallbacks: {
      modes: {
        worktree: { engine: 'antigravity', model: 'flash', effort: '' },
        readonly: { engine: 'codex', model: 'gpt-5.4', effort: 'high' },
        review: { engine: 'claude', model: 'sonnet', effort: 'medium' },
      },
      global: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'medium' },
    },
  });

  // Same engine distinct model allowed (pro -> flash -> codex)
  const sameEngineChain = buildDispatchFallbackChain({
    threadType: 'worktree',
    primary: { engine: 'antigravity', model: 'pro', effort: '' },
    effectiveFallbacks: eff,
    allowFallback: 'auto',
  });
  assert.equal(sameEngineChain.enabled, true);
  assert.equal(sameEngineChain.chain.length, 3);
  assert.equal(sameEngineChain.chain[0].hopIndex, 0);
  assert.equal(sameEngineChain.chain[1].engine, 'antigravity');
  assert.equal(sameEngineChain.chain[1].model, 'flash');
  assert.equal(sameEngineChain.chain[2].engine, 'codex');

  // Dedup removes duplicate candidate key and prevents loops
  const dedupedChain = buildDispatchFallbackChain({
    threadType: 'readonly',
    primary: { engine: 'codex', model: 'gpt-5.4', effort: 'high' },
    effectiveFallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.4', effort: 'high' } },
      global: { engine: 'claude', model: 'opus', effort: 'max' },
    },
    allowFallback: 'auto',
  });
  assert.equal(dedupedChain.chain.length, 2);
  assert.equal(dedupedChain.chain[1].hopIndex, 1);
  assert.equal(dedupedChain.chain[1].role, 'global_fallback');

  // Sidecar drawer default enables fallback; deviation or explicit override disables fallback
  const drawerDefaultChain = buildDispatchFallbackChain({
    threadType: 'worktree',
    primary: { engine: 'antigravity', model: 'pro', effort: '' },
    effectiveFallbacks: eff,
    requestedEngine: 'antigravity',
    requestedModel: 'pro',
    settingsDefaultEngine: 'antigravity',
    matchesSettingsDefaultModel: true,
    fromSettingsDefault: true,
    allowFallback: 'auto',
  });
  assert.equal(drawerDefaultChain.enabled, true);

  const explicitOverrideChain = buildDispatchFallbackChain({
    threadType: 'worktree',
    primary: { engine: 'claude', model: 'opus', effort: 'max' },
    effectiveFallbacks: eff,
    requestedEngine: 'claude',
    requestedModel: 'opus',
    settingsDefaultEngine: 'antigravity',
    matchesSettingsDefaultModel: false,
    fromSettingsDefault: true, // even if caller tries to forge flag, deviation disables fallback
    allowFallback: 'auto',
  });
  assert.equal(explicitOverrideChain.enabled, false);
  assert.equal(explicitOverrideChain.chain.length, 1);

  const dossierDisabled = buildDispatchFallbackChain({
    threadType: 'readonly',
    primary: { engine: 'antigravity', model: 'pro', effort: '' },
    effectiveFallbacks: eff,
    purpose: 'task_dossier_refresh',
    allowFallback: true,
  });
  assert.equal(dossierDisabled.enabled, false);

  const explicitFalse = buildDispatchFallbackChain({
    threadType: 'readonly',
    primary: { engine: 'antigravity', model: 'pro', effort: '' },
    effectiveFallbacks: eff,
    allowFallback: false,
  });
  assert.equal(explicitFalse.enabled, false);

  // Error classifier covers fail-closed vs fallbackable cases
  assert.equal(
    classifyFallbackError({ phase: 1, error: Object.assign(new Error('secret'), { code: 'claude_ssh_secret_detected' }) }).fallbackable,
    false,
  );
  assert.equal(
    classifyFallbackError({ phase: 1, error: Object.assign(new Error('forbidden'), { code: 'claude_ssh_stdin_review_worktree_forbidden' }) }).reason,
    'capability_incompatible',
  );
  assert.equal(
    classifyFallbackError({ phase: 2, rateLimitRejected: true, hasSubstantiveOutput: false }).reason,
    'quota_exhausted',
  );
  assert.equal(
    classifyFallbackError({ phase: 2, rateLimitRejected: true, hasSubstantiveOutput: true }).fallbackable,
    false,
  );
});

test('Phase 1 fallback: precheck before createGitWorktree, single worktree reuse, rollback on exhaust, security invariant & fail-closed secret', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-fb-phase1-');
  const repoDir = join(env.tempRoot, 'repo-p1');
  initGitRepo(repoDir, 'dev');
  const key = normalizeKey(repoDir);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-p1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] P1Test',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  // Case A: SSH stdin_review worktree incompatibility -> precheck fails before worktree -> Codex hop succeeds + creates worktree ONCE
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: { host: 'devbox.example', mode: 'stdin_review' },
      modeModels: { readonly: { model: 'sonnet', effort: 'high' } },
    },
    fallbacks: {
      modes: {
        worktree: { engine: 'codex', model: 'gpt-5.4', effort: 'xhigh' },
        readonly: { engine: 'codex', model: 'gpt-5.4', effort: 'xhigh' },
      },
      global: null,
    },
  });

  const codexCalls = [];
  const claudeCalls = [];
  const fakeCodex = makeFakeCodexDeps({ dispatchedCalls: codexCalls });
  const fakeClaude = makeFakeClaudeDeps({ dispatchedCalls: claudeCalls });

  const wtFallbackThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-p1',
    title: 'Phase1 StdinReview Fallback',
    taskPrompt: 'Implement feature safely.',
    threadType: 'worktree',
    createWorktree: true,
    codexDeps: fakeCodex,
    claudeDeps: fakeClaude,
  });

  assert.equal(claudeCalls.length, 0, 'Precheck must fail before spawning Claude SSH stdin_review on worktree');
  assert.equal(codexCalls.length, 1);
  assert.equal(wtFallbackThread.engine, 'codex');
  assert.equal(wtFallbackThread.engineSource, 'fallback_mode');
  assert.equal(wtFallbackThread.modelSource, 'fallback_mode');
  assert.equal(wtFallbackThread.settingsOverride, undefined);
  assert.equal(wtFallbackThread.fallbackInfo.applied, true);
  assert.equal(wtFallbackThread.fallbackInfo.phase, 1);
  assert.equal(wtFallbackThread.fallbackInfo.hopIndex, 1);
  assert.equal(wtFallbackThread.fallbackInfo.reason, 'capability_incompatible');
  assert.equal(existsSync(wtFallbackThread.worktreePath), true);
  assert.match(formatFallbackSummary(wtFallbackThread.fallbackInfo, 'en'), /codex/i);

  // Case B: Security invariant across hops — readonly thread falling back to Codex MUST enforce read-only sandbox!
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    codex: { worktreeSandboxMode: 'workspace-write' },
    claude: {
      transport: 'local',
      worktreePermissionMode: 'bypassPermissions',
    },
    fallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.4', effort: 'high' } },
      global: null,
    },
  });
  const roCodexCalls = [];
  const roFailClaude = makeFakeClaudeDeps({
    found: false, // binary missing triggers engine_unavailable -> codex
  });
  const roCodex = makeFakeCodexDeps({ dispatchedCalls: roCodexCalls });
  const roThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-p1',
    title: 'Readonly Security Check',
    taskPrompt: 'Inspect files read-only.',
    threadType: 'readonly',
    createWorktree: false,
    permissionMode: 'bypassPermissions',
    claudeDeps: roFailClaude,
    codexDeps: roCodex,
  });
  assert.equal(roThread.engine, 'codex');
  assert.equal(roThread.codex.sandboxMode, 'read-only', 'Readonly fallback to Codex must enforce read-only sandbox');

  // Case C: Single worktree reuse when Hop 0 fails mid-dispatch after worktree creation, then AGY quota precheck + rollback on total failure
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    claude: { transport: 'local' },
    fallbacks: {
      modes: { worktree: { engine: 'claude', model: 'sonnet', effort: 'high' } },
      global: { engine: 'antigravity', model: 'MODEL_QUOTA_ZERO' },
    },
  });
  await startMockLsServer(t, {
    models: [
      {
        modelId: 'MODEL_QUOTA_ZERO',
        modelEnum: 'MODEL_PLACEHOLDER_M99',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M99' },
        label: 'Zero Quota Model',
        quotaInfo: { remainingFraction: 0 },
      },
    ],
  });

  const cCallsFail = [];
  const claudeCallsReuse = [];
  const codexQuotaFail = makeFakeCodexDeps({
    dispatchedCalls: cCallsFail,
    failDispatchWith: () => Object.assign(new Error('429 insufficient_quota'), { statusCode: 429 }),
  });
  const claudeOkReuse = makeFakeClaudeDeps({ dispatchedCalls: claudeCallsReuse });

  const reusedWtThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-p1',
    title: 'Reuse Worktree Across Hops',
    taskPrompt: 'Fix module cleanly.',
    threadType: 'worktree',
    codexDeps: codexQuotaFail,
    claudeDeps: claudeOkReuse,
  });
  assert.equal(reusedWtThread.engine, 'claude');
  assert.equal(claudeCallsReuse[0].cwd, reusedWtThread.worktreePath);
  const wtListOut = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
  const wtPaths = wtListOut
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length).trim());
  assert.equal(wtPaths.length, 3, 'Main repo + 2 successful worktree threads only (no duplicate/orphaned worktrees)');

  // Total failure rolls back fresh worktree (both codex + claude + exhausted AGY)
  const preBranches = execFileSync('git', ['branch', '--list'], { cwd: repoDir, encoding: 'utf8' });
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-p1',
        title: 'All Hops Exhausted Rollback',
        taskPrompt: 'Do work.',
        threadType: 'worktree',
        codexDeps: codexQuotaFail,
        claudeDeps: makeFakeClaudeDeps({ found: false }),
      }),
    /exhausted|quota_exhausted/i,
  );
  const postBranches = execFileSync('git', ['branch', '--list'], { cwd: repoDir, encoding: 'utf8' });
  assert.equal(postBranches, preBranches, 'All-failed chain must roll back fresh branch/worktree completely');

  // Case D: Fail-Closed claude_ssh_secret_detected MUST NEVER fallback to Codex or any other engine!
  saveSettings({
    scope: 'global',
    defaultEngines: { review: 'claude', worktree: 'codex', readonly: 'codex' },
    claude: {
      transport: 'ssh',
      ssh: { host: 'devbox.example', mode: 'stdin_review' },
    },
    fallbacks: {
      modes: { review: { engine: 'codex', model: 'gpt-5.4', effort: 'high' } },
      global: null,
    },
  });
  const secretEscapeCodexCalls = [];
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-p1',
        title: 'Secret FailClosed Check',
        taskPrompt: `Check token ${'ghp'}_${'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'} in diff.`,
        threadType: 'review',
        createWorktree: false,
        claudeDeps: makeFakeClaudeDeps(),
        codexDeps: makeFakeCodexDeps({ dispatchedCalls: secretEscapeCodexCalls }),
      }),
    (err) => err?.code === 'claude_ssh_secret_detected',
  );
  assert.equal(secretEscapeCodexCalls.length, 0, 'claude_ssh_secret_detected MUST NEVER fall back to Codex');
});

test('Events & transcript error/substantive-output extraction for Claude, Codex, and Antigravity', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-fb-events-');
  const claudeRun = join(env.stateDir, 'claude-runs', 'thr-ev-c');
  mkdirSync(claudeRun, { recursive: true });
  const claudeEvPath = join(claudeRun, 'events.jsonl');
  writeFileSync(
    claudeEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'hello' }),
      JSON.stringify({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your limit" }] } }),
      JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1776000000 } }),
    ].join('\n') + '\n',
    'utf8',
  );
  const clAct = peekClaudeLiveActivity('thr-ev-c', { overrideEventsPath: claudeEvPath, runState: 'RUN_STATE_IDLE' });
  assert.equal(clAct.rateLimitRejected, true);
  assert.equal(clAct.assistantErrorType, 'rate_limit');
  assert.equal(clAct.hasTurnError, true);
  assert.equal(clAct.hasSubstantiveAssistantText, false, 'Error assistant message must not mark substantive assistant text');

  // Transcript ERROR_MESSAGE + userTurnCount
  const agyConvDir = join(env.appDataDir, 'brain', 'conv-agy-ev', '.system_generated', 'logs');
  mkdirSync(agyConvDir, { recursive: true });
  writeFileSync(
    join(agyConvDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start' }),
      JSON.stringify({ step_index: 1, type: 'ERROR_MESSAGE', content: 'HTTP 429 resource_exhausted' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const agyAct = peekLiveActivity('conv-agy-ev', { runState: 'RUN_STATE_IDLE' });
  assert.equal(agyAct.hasTurnError, true);
  assert.match(agyAct.lastError, /429/);
  assert.equal(agyAct.hasSubstantiveAssistantText, false);
  assert.equal(agyAct.userTurnCount, 1);

  // Codex substantive text check
  const codexRun = join(env.stateDir, 'codex-runs', 'thr-ev-x');
  mkdirSync(codexRun, { recursive: true });
  const codexEvPath = join(codexRun, 'events.jsonl');
  writeFileSync(
    codexEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'hi' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Real analysis done.' } }),
      JSON.stringify({ type: 'turn.failed', error: { message: '429 rate limit' } }),
    ].join('\n') + '\n',
    'utf8',
  );
  const cxAct = peekCodexLiveActivity('thr-ev-x', { overrideEventsPath: codexEvPath, runState: 'RUN_STATE_IDLE' });
  assert.equal(cxAct.hasTurnError, true);
  assert.equal(cxAct.hasSubstantiveAssistantText, true);
});

test('Phase 2 async first-turn fast-fail fallback, in-place reuse, unique completion callback, and all 7 guardrails', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-fb-phase2-');
  const repoDir = join(env.tempRoot, 'repo-p2');
  initGitRepo(repoDir, 'dev');
  const key = normalizeKey(repoDir);

  const mockLs = await startMockLsServer(t, {
    models: [
      { modelId: 'pro', modelEnum: 'MODEL_PRO', label: 'Gemini Pro', isRecommended: true },
    ],
  });

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-p2',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] P2Test',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  // 1. Claude rate_limit_event on turn 1 fast fail -> Codex fallback IN-PLACE -> completion callback includes Auto-Fallback
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: { transport: 'local', modeModels: { worktree: { model: 'sonnet', effort: 'high' } } },
    fallbacks: {
      modes: { worktree: { engine: 'codex', model: 'gpt-5.4', effort: 'high' } },
      global: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'medium' },
    },
  });

  const claudeCallsP2 = [];
  const codexCallsP2 = [];
  const claudeRateLimitDeps = makeFakeClaudeDeps({
    dispatchedCalls: claudeCallsP2,
    delayMs: 15,
    exitCode: 1,
    turn1Events: [
      { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your limit" }] } },
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } },
    ],
  });
  const codexSuccessDeps = makeFakeCodexDeps({
    dispatchedCalls: codexCallsP2,
    delayMs: 25,
    exitCode: 0,
    turn1Events: [
      { type: 'item.completed', item: { id: 'msg1', type: 'agent_message', text: '### 线程总结\nImplemented via fallback.' } },
      { type: 'turn.completed' },
    ],
  });

  const p2Thread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-p2',
    title: 'Phase2 Claude Rate Limit Fallback',
    taskPrompt: 'Implement module B.',
    threadType: 'worktree',
    claudeDeps: claudeRateLimitDeps,
    codexDeps: codexSuccessDeps,
  });
  const origWorktreePath = p2Thread.worktreePath;

  const doneAfterP2 = await waitFor(() => {
    const cur = queryThreadById(openStoreDb(), p2Thread.threadId, { includeTaskPrompt: true });
    return cur && cur.engine === 'codex' && cur.runState === 'RUN_STATE_IDLE' && cur.lastCompletedAt ? cur : null;
  }, { timeoutMs: 5000 });

  assert.ok(doneAfterP2, 'Phase 2 must transparently switch Claude -> Codex and finish');
  assert.equal(doneAfterP2.threadId, p2Thread.threadId, 'Must reuse same thr-NNN');
  assert.equal(doneAfterP2.worktreePath, origWorktreePath, 'Must reuse same worktreePath');
  assert.equal(doneAfterP2.engineSource, 'fallback_mode');
  assert.equal(doneAfterP2.modelSource, 'fallback_mode');
  assert.equal(doneAfterP2.fallbackInfo.applied, true);
  assert.equal(doneAfterP2.fallbackInfo.phase, 2);
  assert.equal(doneAfterP2.fallbackInfo.reason, 'quota_exhausted');
  assert.match(doneAfterP2.lastSummary, /Implemented via fallback/);
  await waitFor(() => existsSync(env.agentApiLogPath));
  const agentCalls = readFileSync(env.agentApiLogPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.equal(agentCalls.length, 1, 'Must fire exactly ONE completion callback after fallback succeeds');
  const cbText = agentCalls[0].argv[agentCalls[0].argv.length - 1] || '';
  assert.match(cbText, /-\s+\*\*Auto-Fallback\*\*:/);

  // Verify SQLite persistence and compact view trimming (_fallbackPlan pruned in compact)
  const compactSnap = await syncThreads({ workspacePath: repoDir, compact: true });
  const compactThr = compactSnap.threads.find((x) => x.threadId === p2Thread.threadId);
  assert.ok(compactThr?.fallbackInfo?.applied);
  assert.equal('_fallbackPlan' in compactThr, false, 'Compact snapshot must strip _fallbackPlan');

  // 2. Same-engine Codex -> Codex fallback increments turnSeq so late turn 1 exit is ignored, + concurrent SQLite lock check
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    fallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'medium' } },
      global: null,
    },
  });
  const cxSameCalls = [];
  const cxFailThenWin = makeFakeCodexDeps({
    dispatchedCalls: cxSameCalls,
    delayMs: 15,
    exitCode: (idx) => (idx === 0 ? 1 : 0),
    turn1Events: (idx) =>
      idx === 0
        ? [{ type: 'turn.failed', error: { message: '429 rate_limit exceeded' } }]
        : [
            { type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Done on hop 1' } },
            { type: 'turn.completed' },
          ],
  });
  const sameEngThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-p2',
    title: 'Codex Same-Engine Fallback',
    taskPrompt: 'Read codebase.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: cxFailThenWin,
  });
  const sameEngDone = await waitFor(() => {
    const cur = queryThreadById(openStoreDb(), sameEngThr.threadId);
    return cur && cur.codex?.turnSeq === 2 && cur.runState === 'RUN_STATE_IDLE' ? cur : null;
  });
  assert.ok(sameEngDone);
  assert.equal(sameEngDone.codex.model, 'gpt-5.3-codex');
  assert.equal(sameEngDone.fallbackInfo.hopIndex, 1);

  // 3. Guardrail negative tests + SQLite concurrency lock
  const manualPendingExits = [];
  const makeTestThreadForGuard = async (name) => {
    const thr = await dispatchThread({
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-p2',
      title: name,
      taskPrompt: 'Guard check.',
      threadType: 'worktree',
      codexDeps: makeFakeCodexDeps({
        manualExit: true,
        pendingExits: manualPendingExits,
        exitCode: 0,
        turn1Events: [{ type: 'turn.completed' }],
      }),
      claudeDeps: makeFakeClaudeDeps({ delayMs: 15 }),
    });
    return thr.threadId;
  };

  // (a) Substantive output: dirty worktree blocks fallback
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    fallbacks: {
      modes: { worktree: { engine: 'claude', model: 'sonnet', effort: 'high' } },
      global: null,
    },
  });
  const dirtyTid = await makeTestThreadForGuard('Guard Dirty WT');
  const dirtyRow = queryThreadById(openStoreDb(), dirtyTid, { includeTaskPrompt: true });
  writeFileSync(join(dirtyRow.worktreePath, 'uncommitted.txt'), 'work in progress\n', 'utf8');
  const dirtyRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: dirtyTid,
    errorMessage: '429 rate_limit',
    claudeDeps: makeFakeClaudeDeps(),
  });
  assert.equal(dirtyRes.triggered, false);
  assert.equal(dirtyRes.reason, 'worktree_dirty_or_ahead');

  // (b) Substantive output: toolStepCount > 0 blocks fallback
  const toolTid = await makeTestThreadForGuard('Guard Tool Step');
  const toolRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: toolTid,
    errorMessage: '429 rate_limit',
    act: { toolStepCount: 1, hasSubstantiveAssistantText: false, hasTurnError: true },
    claudeDeps: makeFakeClaudeDeps(),
  });
  assert.equal(toolRes.triggered, false);
  assert.equal(toolRes.reason, 'has_tool_steps');
  assert.equal(queryThreadById(openStoreDb(), toolTid, { includeTaskPrompt: true })._fallbackPlan?.enabled, false);

  // (c) Substantive output: assistant text blocks fallback (own fresh thread)
  const txtTid = await makeTestThreadForGuard('Guard Assistant Text');
  const txtRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: txtTid,
    errorMessage: '429 rate_limit',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: true, hasTurnError: true },
    claudeDeps: makeFakeClaudeDeps(),
  });
  assert.equal(txtRes.triggered, false);
  assert.equal(txtRes.reason, 'has_assistant_text');

  // (d) Outside 90s fast-fail window blocks fallback and disables _fallbackPlan (P2-1)
  const slowTid = await makeTestThreadForGuard('Guard 90s Window');
  updateThreadFieldsOptimistic(openStoreDb(), slowTid, (f) => {
    f._fallbackPlan.turnStartedAt = new Date(Date.now() - FALLBACK_FAST_FAIL_WINDOW_MS - 5000).toISOString();
    return f;
  });
  const slowRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: slowTid,
    errorMessage: '429 rate_limit',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
    claudeDeps: makeFakeClaudeDeps(),
  });
  assert.equal(slowRes.triggered, false);
  assert.equal(slowRes.reason, 'outside_fast_fail_window');
  assert.equal(queryThreadById(openStoreDb(), slowTid, { includeTaskPrompt: true })._fallbackPlan?.enabled, false);

  // (e) Canceled thread blocks fallback
  const cancelTid = await makeTestThreadForGuard('Guard Canceled');
  updateThreadFieldsOptimistic(openStoreDb(), cancelTid, (f) => {
    f.canceledAt = new Date().toISOString();
    return f;
  });
  const cancelRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: cancelTid,
    errorMessage: '429 rate_limit',
    claudeDeps: makeFakeClaudeDeps(),
  });
  assert.equal(cancelRes.triggered, false);
  assert.equal(cancelRes.reason, 'canceled');

  // (f) Ordinary non-infra error blocks fallback (own fresh thread)
  const bizTid = await makeTestThreadForGuard('Guard Non-Fallback Error');
  const bizRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: bizTid,
    errorMessage: 'ReferenceError: foo is not defined at app.js:10',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
    claudeDeps: makeFakeClaudeDeps(),
  });
  assert.equal(bizRes.triggered, false);
  assert.equal(bizRes.reason, 'non_fallbackable_error');

  // (g) Follow-up sendThreadMessage permanently deletes _fallbackPlan
  const followTid = await makeTestThreadForGuard('Guard FollowUp Deletes Plan');
  while (manualPendingExits.length > 0) {
    manualPendingExits.shift()(0);
  }
  await waitFor(() => queryThreadById(openStoreDb(), followTid)?.runState === 'RUN_STATE_IDLE');
  await sendThreadMessage({
    threadId: followTid,
    coordinatorId: 'conv-coord-p2',
    workspacePath: repoDir,
    message: 'User follow-up',
    codexDeps: makeFakeCodexDeps({ delayMs: 20, exitCode: 0, turn1Events: [{ type: 'turn.completed' }] }),
  });
  await waitFor(() => queryThreadById(openStoreDb(), followTid)?.runState === 'RUN_STATE_IDLE');
  const afterFollow = queryThreadById(openStoreDb(), followTid, { includeTaskPrompt: true });
  assert.equal('_fallbackPlan' in afterFollow, false, 'Follow-up must permanently delete _fallbackPlan');

  // (h) Concurrent single-winner SQLite lock: only ONE caller wins for the same hop
  const raceTid = await makeTestThreadForGuard('Guard Concurrent Lock');
  const raceClaudeCalls = [];
  const raceClaude = makeFakeClaudeDeps({
    dispatchedCalls: raceClaudeCalls,
    delayMs: 20,
    exitCode: 0,
    turn1Events: [{ type: 'result', subtype: 'success', is_error: false, result: 'done' }],
  });
  const [raceA, raceB] = await Promise.all([
    maybeExecuteAsyncFirstTurnFallback({
      threadId: raceTid,
      trigger: 'cli_turn_exit',
      errorMessage: '429 rate_limit',
      act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
      claudeDeps: raceClaude,
    }),
    maybeExecuteAsyncFirstTurnFallback({
      threadId: raceTid,
      trigger: 'sync_threads',
      errorMessage: '429 rate_limit',
      act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
      claudeDeps: raceClaude,
    }),
  ]);
  const winners = [raceA, raceB].filter((r) => r.triggered);
  assert.equal(winners.length, 1, 'Exactly one concurrent Phase 2 fallback caller may win');
  assert.equal(raceClaudeCalls.length, 1);
  while (manualPendingExits.length > 0) {
    manualPendingExits.shift()(0);
  }
  await waitFor(() => queryThreadById(openStoreDb(), raceTid)?.runState === 'RUN_STATE_IDLE');
  // Verify stale hop/engine snapshot from Hop 0 cannot overwrite switched Hop 1
  const switchedSnap = queryThreadById(openStoreDb(), raceTid);
  assert.equal(switchedSnap.engine, 'claude');
  assert.equal(switchedSnap.fallbackInfo.hopIndex, 1);

  // 4. Exhaustion across all Phase 2 hops marks fallbackInfo.exhausted + bucket='waiting', waitingReason='error'
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    fallbacks: {
      modes: { readonly: { engine: 'claude', model: 'sonnet', effort: 'high' } },
      global: null,
    },
  });
  const exhCalls = [];
  const exhThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-p2',
    title: 'Exhausted All Hops',
    taskPrompt: 'Test exhaustion.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({
      dispatchedCalls: exhCalls,
      delayMs: 15,
      exitCode: 1,
      turn1Events: [{ type: 'turn.failed', error: { message: '503 service unavailable' } }],
    }),
    claudeDeps: makeFakeClaudeDeps({ found: false }),
  });
  const exhDone = await waitFor(() => {
    const cur = queryThreadById(openStoreDb(), exhThread.threadId);
    return cur && cur.fallbackInfo?.exhausted ? cur : null;
  });
  assert.ok(exhDone, 'Total Phase 2 exhaustion must set fallbackInfo.exhausted = true');
  assert.equal(exhDone.bucket, 'waiting');
  assert.equal(exhDone.waitingReason, 'error');
  assert.ok(exhDone.error);
});

test('Phase 2 Antigravity transcript error via syncThreads & Sidecar HTTP GET 405 / POST 200', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-fb-http-');
  const repoDir = join(env.tempRoot, 'repo-http');
  initGitRepo(repoDir, 'dev');
  const key = normalizeKey(repoDir);

  const mockLs = await startMockLsServer(t, {
    models: [{ modelId: 'pro', modelEnum: 'MODEL_PRO', label: 'Gemini Pro', isRecommended: true }],
  });
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-agy-p2',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] AgyP2',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
    fallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.4', effort: 'high' } },
      global: null,
    },
  });

  // 1. AGY turn 1 fails with ERROR_MESSAGE -> syncThreads triggers Phase 2 fallback to injected fake Codex (P2-9)
  const agyCodexCalls = [];
  const agyFailThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-agy-p2',
    title: 'AGY Phase 2 Fallback',
    taskPrompt: 'Analyze logs.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({
      dispatchedCalls: agyCodexCalls,
      delayMs: 25,
      exitCode: 0,
      turn1Events: [{ type: 'turn.completed' }],
    }),
  });
  assert.equal(agyFailThr.engine, 'antigravity');
  assert.equal('_fallbackPlan' in agyFailThr, false, 'P2-4: dispatchThread must strip _fallbackPlan from returned object');

  const logDir = join(env.appDataDir, 'brain', agyFailThr.conversationId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start', created_at: new Date().toISOString() }),
      JSON.stringify({ step_index: 1, type: 'ERROR_MESSAGE', content: 'HTTP 429 rate_limit exceeded', created_at: new Date().toISOString() }),
    ].join('\n') + '\n',
    'utf8',
  );
  mockLs.convStates.set(agyFailThr.conversationId, {
    id: agyFailThr.conversationId,
    state: { runState: 'RUN_STATE_IDLE' },
    annotations: {},
  });

  const syncRes = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-agy-p2',
    backgroundSideEffects: false,
  }).catch(() => null);
  assert.ok(syncRes);
  const afterSyncRow = queryThreadById(openStoreDb(), agyFailThr.threadId);
  assert.equal(afterSyncRow.engine, 'codex', 'P2-9: syncThreads MUST strictly switch failed AGY turn 1 to Codex');
  assert.equal(agyCodexCalls.length, 1);
  await waitFor(() => queryThreadById(openStoreDb(), agyFailThr.threadId)?.runState === 'RUN_STATE_IDLE');

  // 2. Sidecar HTTP contract: GET /api/settings_save AND /api/settings_save_get with fallbacks -> 405, POST -> 200
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  assert.match(mainSrc, /SERVER_API_REVISION\s*=\s*39\s*;/);
  assert.match(mainSrc, /'model_fallback_settings'/);
  assert.match(mainSrc, /findForbiddenGetSettingsField[\s\S]*fallbacks/);

  const sdkStub = join(env.tempRoot, 'sdk-http-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response { constructor(body, init = {}) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.pages = []; this.routes = []; globalThis.__PT_ROUTES = this.routes; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}`,
    'utf8',
  );
  const loaderPath = join(env.tempRoot, 'sdk-http-loader.mjs');
  writeFileSync(
    loaderPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}`,
    'utf8',
  );
  const driverOut = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const getRoute = routes.find((r) => r.path === '/api/settings_save' && r.method === 'GET');
const getSuffixRoute = routes.find((r) => r.path === '/api/settings_save_get' && r.method === 'GET');
const postRoute = routes.find((r) => r.path === '/api/settings_save' && r.method === 'POST');
const getRaw = await getRoute.handler({ scope: 'global', fallbacks: JSON.stringify({ global: { engine: 'codex', model: 'gpt-5.4' } }) });
const getSuffixRaw = await getSuffixRoute.handler({ scope: 'global', fallbacks: JSON.stringify({ global: { engine: 'claude', model: 'sonnet' } }) });
const getRes = typeof getRaw?.body === 'string' ? JSON.parse(getRaw.body) : getRaw;
const getSuffixRes = typeof getSuffixRaw?.body === 'string' ? JSON.parse(getSuffixRaw.body) : getSuffixRaw;
const postRes = await postRoute.handler({ scope: 'global', fallbacks: { global: { engine: 'codex', model: 'gpt-5.4', effort: 'high' } } });
process.stdout.write(JSON.stringify({ getStatus: getRaw?.init?.status || getRes?.statusCode, getRes, getSuffixStatus: getSuffixRaw?.init?.status || getSuffixRes?.statusCode, getSuffixRes, postRes }));`,
    ],
    { encoding: 'utf8', env: process.env },
  );
  const httpOut = JSON.parse(driverOut.trim());
  assert.equal(httpOut.getStatus, 405);
  assert.equal(httpOut.getRes.ok, false);
  assert.equal(httpOut.getRes.statusCode, 405);
  assert.equal(httpOut.getRes.errorCode, 'method_not_allowed');
  assert.equal(httpOut.getSuffixStatus, 405);
  assert.equal(httpOut.getSuffixRes.ok, false);
  assert.equal(httpOut.getSuffixRes.errorCode, 'method_not_allowed');
  assert.equal(httpOut.postRes.ok, true);
  assert.deepEqual(httpOut.postRes.settings.fallbacks.global, {
    engine: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
  });
  const mcpSrc = readFileSync(join(REPO_ROOT, 'mcp', 'server.mjs'), 'utf8');
  assert.match(mcpSrc, /Auto-Fallback Applied/);
});

test('R1 regressions: stale engine cleanup & bucket (P0-1), 3-hop same-engine (P1-3), follow-up exhaust clear (P1-5), inherit dedup (P2-2), _fallbackPlan strip (P2-4), P2-5 regex', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-fb-r1a-');
  const repoDir = join(env.tempRoot, 'repo-r1a');
  initGitRepo(repoDir, 'dev');
  const key = normalizeKey(repoDir);

  await startMockLsServer(t, {
    models: [
      { modelId: 'gemini-pro', modelOrAlias: { model: 'MODEL_PRO' }, label: 'Gemini Pro', isRecommended: true },
      { modelId: 'sonnet', modelOrAlias: { model: 'MODEL_SONNET' }, label: 'Claude Sonnet 4.6' },
    ],
  });
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-r1a',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] R1A',
    model: 'MODEL_PRO',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  // P2-5: Plain text with bare '503' or '502' must NOT falsely match as retryable/fallbackable infra status
  assert.equal(classifyFallbackError({ phase: 2, error: 'SyntaxError at line 503 near thr-502 (code 4290)' }).fallbackable, false);
  assert.equal(classifyFallbackError({ phase: 2, error: 'Build script line 401 failed near bar-429' }).fallbackable, false);
  assert.equal(classifyFallbackError({ phase: 2, error: 'HTTP status 503 upstream overload' }).fallbackable, true);
  assert.equal(classifyFallbackError({ phase: 2, error: 'Rate limit exceeded (429)' }).fallbackable, true);

  // P2-2: 'inherit' and empty CLI slug deduplicate against resolved coordinator/primary baseline
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'antigravity', readonly: 'codex', review: 'claude' },
    defaults: { worktree: 'MODEL_PRO', readonly: 'gpt-5.4', review: 'sonnet' },
    codex: { reasoningEffort: 'high', worktreeEffort: 'high' },
    claude: { effort: 'medium', worktreeEffort: 'medium' },
    fallbacks: {
      modes: {
        worktree: { engine: 'antigravity', model: 'inherit' },
        readonly: { engine: 'codex', model: '' },
        review: { engine: 'claude', model: '' },
      },
      global: null,
    },
  });
  const dedupAgyThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1a',
    title: 'Dedup AGY Inherit',
    taskPrompt: 'Check AGY dedup.',
    threadType: 'worktree',
  });
  assert.equal('_fallbackPlan' in dedupAgyThr, false, 'P2-4: returned thread must omit _fallbackPlan');
  assert.equal(queryThreadById(openStoreDb(), dedupAgyThr.threadId, { includeTaskPrompt: true })._fallbackPlan, undefined);

  const dedupCodexManual = [];
  const dedupCodexThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1a',
    title: 'Dedup Codex Blank Slug',
    taskPrompt: 'Check Codex blank dedup.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({ manualExit: true, pendingExits: dedupCodexManual, exitCode: 0 }),
  });
  assert.equal('_fallbackPlan' in dedupCodexThr, false);
  assert.equal(queryThreadById(openStoreDb(), dedupCodexThr.threadId, { includeTaskPrompt: true })._fallbackPlan, undefined);
  while (dedupCodexManual.length > 0) dedupCodexManual.shift()(0);
  await waitFor(() => queryThreadById(openStoreDb(), dedupCodexThr.threadId)?.runState === 'RUN_STATE_IDLE');

  // P0-1: Cross-engine Phase 2 fallback atomically clears stale engine fields & computeThreadBucket recovers cleanly
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'codex', review: 'codex' },
    fallbacks: {
      modes: { worktree: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' } },
      global: null,
    },
  });
  const p0Calls = [];
  const p0Thr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1a',
    title: 'P0-1 Cross Engine Cleanup',
    taskPrompt: 'Fix auth bug.',
    threadType: 'worktree',
    claudeDeps: makeFakeClaudeDeps({
      delayMs: 25,
      exitCode: 1,
      turn1Events: [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }],
    }),
    codexDeps: makeFakeCodexDeps({
      dispatchedCalls: p0Calls,
      delayMs: 25,
      exitCode: 0,
      turn1Events: [{ type: 'turn.completed' }],
    }),
  });
  updateThreadFieldsOptimistic(openStoreDb(), p0Thr.threadId, (f) => {
    f.claude = { ...(f.claude || {}), abnormalExit: true, exitCode: 1 };
    f.mirrorPullback = { status: 'failed', reason: 'stale_mirror' };
    return f;
  });
  const p0Done = await waitFor(() => {
    const cur = queryThreadById(openStoreDb(), p0Thr.threadId);
    return cur && cur.engine === 'codex' && cur.runState === 'RUN_STATE_IDLE' ? cur : null;
  });
  assert.ok(p0Done, 'P0-1 thread must switch to codex and finish cleanly');
  assert.equal(p0Done.claude, undefined, 'P0-1: stale claude sub-object must be deleted');
  assert.equal(p0Done.mirrorPullback, undefined, 'P0-1: stale mirrorPullback must be deleted');
  assert.notEqual(p0Done.waitingReason, 'error', 'P0-1: completed switched thread must not be stuck in waiting/error');
  assert.equal(p0Done.waitingReason, 'review');
  const p0Board = loadRegistry().threads[p0Thr.threadId];
  assert.notEqual(p0Board.waitingReason, 'error');
  assert.equal(p0Board.waitingReason, 'review');

  // P1-3: 3-hop same-engine chain (codex gpt-5.4 -> codex gpt-5.3-codex -> claude sonnet) reaches Hop 2!
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    defaults: { readonly: 'gpt-5.4' },
    codex: { readonlyEffort: 'high' },
    fallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' } },
      global: { engine: 'claude', model: 'sonnet', effort: 'high' },
    },
  });
  const threeHopCodexCalls = [];
  const threeHopClaudeCalls = [];
  const threeHopThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1a',
    title: 'P1-3 Three-Hop Chain',
    taskPrompt: 'Analyze build.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({
      dispatchedCalls: threeHopCodexCalls,
      delayMs: 20,
      exitCode: () => 1,
      turn1Events: () => [{ type: 'turn.failed', error: { message: 'HTTP status 503 overloaded' } }],
    }),
    claudeDeps: makeFakeClaudeDeps({
      dispatchedCalls: threeHopClaudeCalls,
      delayMs: 20,
      exitCode: 0,
      turn1Events: [{ type: 'result', subtype: 'success', is_error: false, result: 'Hop 2 done' }],
    }),
  });
  const threeHopDone = await waitFor(() => {
    const cur = queryThreadById(openStoreDb(), threeHopThr.threadId);
    return cur && cur.engine === 'claude' && cur.runState === 'RUN_STATE_IDLE' ? cur : null;
  });
  assert.ok(threeHopDone, 'P1-3: 3-hop same-engine chain must reach global Claude Hop 2');
  assert.equal(threeHopCodexCalls.length, 2);
  assert.equal(threeHopClaudeCalls.length, 1);
  assert.equal(threeHopDone.fallbackInfo.hopIndex, 2);
  assert.equal(threeHopDone.fallbackInfo.applied, true);
  assert.equal(threeHopDone.codex, undefined, 'P0-1: codex sub-object removed after switching to claude');

  // P1-5: sendThreadMessage clears fallbackInfo.exhausted cleanly (deletes if !applied, clears exhausted if applied)
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    fallbacks: {
      modes: { readonly: { engine: 'claude', model: 'sonnet', effort: 'high' } },
      global: null,
    },
  });
  const exhFollowThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1a',
    title: 'P1-5 Clear Exhausted On FollowUp',
    taskPrompt: 'First try.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({
      delayMs: 20,
      exitCode: 1,
      turn1Events: [{ type: 'turn.failed', error: { message: 'HTTP status 503 down' } }],
    }),
    claudeDeps: makeFakeClaudeDeps({ found: false }),
  });
  await waitFor(() => queryThreadById(openStoreDb(), exhFollowThr.threadId)?.fallbackInfo?.exhausted);
  await sendThreadMessage({
    threadId: exhFollowThr.threadId,
    coordinatorId: 'conv-coord-r1a',
    workspacePath: repoDir,
    message: 'Retry after user fixed env',
    codexDeps: makeFakeCodexDeps({ delayMs: 20, exitCode: 0, turn1Events: [{ type: 'turn.completed' }] }),
  });
  const exhAfterFollow = await waitFor(() => {
    const cur = queryThreadById(openStoreDb(), exhFollowThr.threadId);
    return cur && cur.runState === 'RUN_STATE_IDLE' && cur.codex?.turnSeq === 2 ? cur : null;
  });
  assert.equal(exhAfterFollow.fallbackInfo, undefined, 'P1-5: unapplied exhausted fallbackInfo deleted on follow-up');
  assert.notEqual(exhAfterFollow.waitingReason, 'error', 'P1-5: completed retry must not remain in waiting/error');
  assert.equal(exhAfterFollow.waitingReason, 'review');

  // P1-5 (applied branch): when Hop 1 was applied before exhausting Hop 2, follow-up preserves applied=true & clears exhausted=false
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    defaults: { readonly: 'gpt-5.4' },
    codex: { readonlyEffort: 'high' },
    fallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' } },
      global: null,
    },
  });
  const exhAppliedThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1a',
    title: 'P1-5 Applied Then Exhausted FollowUp',
    taskPrompt: 'Try twice then fail.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({
      delayMs: 20,
      exitCode: () => 1,
      turn1Events: () => [{ type: 'turn.failed', error: { message: 'HTTP status 503 down' } }],
    }),
  });
  await waitFor(() => queryThreadById(openStoreDb(), exhAppliedThr.threadId)?.fallbackInfo?.exhausted);
  await sendThreadMessage({
    threadId: exhAppliedThr.threadId,
    coordinatorId: 'conv-coord-r1a',
    workspacePath: repoDir,
    message: 'Retry on applied Hop 1',
    codexDeps: makeFakeCodexDeps({ delayMs: 20, exitCode: 0, turn1Events: [{ type: 'turn.completed' }] }),
  });
  const exhAppliedAfterFollow = await waitFor(() => {
    const cur = queryThreadById(openStoreDb(), exhAppliedThr.threadId);
    return cur && cur.runState === 'RUN_STATE_IDLE' && cur.fallbackInfo?.exhausted === false ? cur : null;
  });
  assert.equal(exhAppliedAfterFollow.fallbackInfo.applied, true);
  assert.equal(exhAppliedAfterFollow.fallbackInfo.exhausted, false);
  assert.equal(exhAppliedAfterFollow.waitingReason, 'review');
});

test('R1 regressions: stale_after_dispatch orphan cleanup (P1-1), AGY exhaust preserve (P1-2), switchingHop lock (P1-4), Stop hook guard (P1-6), AGY P2-1 unblock', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-fb-r1b-');
  const repoDir = join(env.tempRoot, 'repo-r1b');
  initGitRepo(repoDir, 'dev');
  const key = normalizeKey(repoDir);

  let injectAgyStaleForCoord = '';
  const mockLs = await startMockLsServer(t, {
    models: [{ modelId: 'gemini-pro', modelOrAlias: { model: 'MODEL_PRO' }, label: 'Gemini Pro', isRecommended: true }],
    onCreateConversation: async () => {
      if (injectAgyStaleForCoord) {
        const tid = injectAgyStaleForCoord;
        injectAgyStaleForCoord = '';
        updateThreadFieldsOptimistic(openStoreDb(), tid, (f) => {
          f.pendingUserMessages = [{ text: 'follow-up mid createConversation' }];
          return f;
        });
      }
      return null;
    },
  });
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-r1b',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] R1B',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  // 1. P1-4: _fallbackPlan.switchingHop / switchToken contention without SQLite lock row
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    fallbacks: {
      modes: { readonly: { engine: 'claude', model: 'sonnet', effort: 'high' } },
      global: null,
    },
  });
  const lockExits = [];
  const lockThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'P1-4 SwitchingHop Lock',
    taskPrompt: 'Wait for switchingHop check.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({ manualExit: true, pendingExits: lockExits, exitCode: 0 }),
  });
  updateThreadFieldsOptimistic(openStoreDb(), lockThr.threadId, (f) => {
    f._fallbackPlan.switchingHop = 1;
    f._fallbackPlan.switchToken = 'active-switch-tok';
    f._fallbackPlan.switchingStartedAtMs = Date.now();
    return f;
  });
  const contendedRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: lockThr.threadId,
    errorMessage: 'HTTP status 429 limit',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
    claudeDeps: makeFakeClaudeDeps(),
  });
  assert.equal(contendedRes.triggered, false);
  assert.equal(contendedRes.reason, 'lock_contended');
  while (lockExits.length > 0) lockExits.shift()(0);
  await waitFor(() => queryThreadById(openStoreDb(), lockThr.threadId)?.runState === 'RUN_STATE_IDLE');

  // 2. P1-1 (CLI): stale_after_dispatch when cancel / pendingUserMessages lands during Phase 2 spawn
  const staleExits0 = [];
  const staleThrCli = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'P1-1 CLI Stale After Dispatch',
    taskPrompt: 'Test orphan CLI cleanup.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({ manualExit: true, pendingExits: staleExits0, exitCode: 1 }),
  });
  const orphanKilledPids = [];
  const orphanExits = [];
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    fallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' } },
      global: null,
    },
  });
  updateThreadFieldsOptimistic(openStoreDb(), staleThrCli.threadId, (f) => {
    f._fallbackPlan.chain = [
      { hopIndex: 0, engine: 'codex', model: 'gpt-5.4', effort: 'high' },
      { hopIndex: 1, engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' },
    ];
    return f;
  });
  const staleCliRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: staleThrCli.threadId,
    errorMessage: 'HTTP status 429 rate_limit',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
    codexDeps: makeFakeCodexDeps({
      manualExit: true,
      pendingExits: orphanExits,
      killedPids: orphanKilledPids,
      onSpawn: () => {
        updateThreadFieldsOptimistic(openStoreDb(), staleThrCli.threadId, (f) => {
          f.pendingUserMessages = [{ text: 'follow-up mid spawn' }];
          return f;
        });
      },
    }),
  });
  assert.equal(staleCliRes.triggered, false);
  assert.equal(staleCliRes.reason, 'stale_after_dispatch');
  assert.equal(orphanKilledPids.length, 1, 'P1-1: orphan CLI process must be killed when CAS skips');
  const afterStaleCli = queryThreadById(openStoreDb(), staleThrCli.threadId, { includeTaskPrompt: true });
  assert.equal(afterStaleCli._fallbackPlan?.switchingHop, undefined, 'P1-4: finally clears switchingHop');
  while (staleExits0.length > 0) staleExits0.shift()(0);

  // 2b. P1-1 (Claude SSH stdin_review): stale_after_dispatch releases nextSshSerialLock and kills orphan child
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    claude: {
      transport: 'ssh',
      ssh: { host: 'ssh-stale.example', mode: 'stdin_review' },
    },
    fallbacks: {
      modes: { readonly: { engine: 'claude', model: 'sonnet', effort: 'high' } },
      global: null,
    },
  });
  const staleSshExits0 = [];
  const staleSshKilled = [];
  const staleSshManual = [];
  const staleThrSsh = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'P1-1 SSH Stale Lock Release',
    taskPrompt: 'Test SSH serial lock release on stale_after_dispatch.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({ manualExit: true, pendingExits: staleSshExits0, exitCode: 1 }),
  });
  const staleSshRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: staleThrSsh.threadId,
    errorMessage: 'HTTP status 429 rate_limit',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
    claudeDeps: makeFakeClaudeDeps({
      manualExit: true,
      pendingExits: staleSshManual,
      killedPids: staleSshKilled,
      onSpawn: () => {
        updateThreadFieldsOptimistic(openStoreDb(), staleThrSsh.threadId, (f) => {
          f.canceledAt = new Date().toISOString();
          return f;
        });
      },
    }),
  });
  assert.equal(staleSshRes.triggered, false);
  assert.equal(staleSshRes.reason, 'stale_after_dispatch');
  assert.equal(staleSshKilled.length, 1, 'P1-1: orphan Claude SSH process must be killed');
  // Verify nextSshSerialLock was released by dispatching another Claude SSH stdin_review thread immediately
  const nextSshFollow = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'Verify SSH Lock Freed',
    taskPrompt: 'Confirm SSH lock free.',
    threadType: 'readonly',
    engine: 'claude',
    model: 'sonnet',
    createWorktree: false,
    claudeDeps: makeFakeClaudeDeps({ delayMs: 15, exitCode: 0 }),
  });
  assert.equal(nextSshFollow.engine, 'claude');
  await waitFor(() => queryThreadById(openStoreDb(), nextSshFollow.threadId)?.runState === 'RUN_STATE_IDLE');
  while (staleSshExits0.length > 0) staleSshExits0.shift()(0);
  saveSettings({
    scope: 'global',
    claude: { transport: 'local' },
  });

  // 3. P1-1 (AGY): stale_after_dispatch deletes orphan AGY conversation
  const deletedBefore = mockLs.deletedConvIds.length;
  const staleAgyManual = [];
  const staleThrAgy = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'P1-1 AGY Stale After Dispatch',
    taskPrompt: 'Test orphan AGY cleanup.',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: makeFakeCodexDeps({ manualExit: true, pendingExits: staleAgyManual, exitCode: 1 }),
  });
  updateThreadFieldsOptimistic(openStoreDb(), staleThrAgy.threadId, (f) => {
    f._fallbackPlan.chain = [
      { hopIndex: 0, engine: 'codex', model: 'gpt-5.4', effort: 'high' },
      { hopIndex: 1, engine: 'antigravity', model: 'MODEL_PRO', effort: '' },
    ];
    return f;
  });
  injectAgyStaleForCoord = staleThrAgy.threadId;
  const staleAgyRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: staleThrAgy.threadId,
    errorMessage: 'HTTP status 503 unavailable',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
  });
  assert.equal(staleAgyRes.triggered, false);
  assert.equal(staleAgyRes.reason, 'stale_after_dispatch');
  assert.ok(mockLs.deletedConvIds.length > deletedBefore, 'P1-1: orphan AGY conversation must be deleted');
  while (staleAgyManual.length > 0) staleAgyManual.shift()(0);

  // 4. P1-2: AGY Phase 2 exhaustion preserves original AGY conversation (neither deleted nor archived)
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
    fallbacks: {
      modes: { readonly: { engine: 'claude', model: 'sonnet', effort: 'high' } },
      global: null,
    },
  });
  const agyExhThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'P1-2 Preserve Original AGY On Exhaust',
    taskPrompt: 'Inspect.',
    threadType: 'readonly',
    createWorktree: false,
  });
  const exhRes = await maybeExecuteAsyncFirstTurnFallback({
    threadId: agyExhThr.threadId,
    errorMessage: 'HTTP status 429 rate_limit',
    act: { toolStepCount: 0, hasSubstantiveAssistantText: false, hasTurnError: true },
    claudeDeps: makeFakeClaudeDeps({ found: false }),
  });
  assert.equal(exhRes.triggered, false);
  assert.equal(exhRes.exhausted, true);
  assert.equal(mockLs.deletedConvIds.includes(agyExhThr.conversationId), false, 'P1-2: exhausted AGY must not delete original conv');
  assert.equal(mockLs.archivedConvIds.includes(agyExhThr.conversationId), false, 'P1-2: exhausted AGY must not archive original conv');
  const agyExhRow = queryThreadById(openStoreDb(), agyExhThr.threadId);
  assert.equal(agyExhRow.conversationId, agyExhThr.conversationId);
  assert.equal(agyExhRow.fallbackInfo.exhausted, true);

  // 5. P1-6: Stop hook suppresses syncCompletionToCoordinator & catch overwrite on lock_contended & exhausted
  const hookLockThr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'P1-6 Stop Hook Suppression',
    taskPrompt: 'Check Stop guard.',
    threadType: 'readonly',
    createWorktree: false,
  });
  const stopLogDir = join(env.appDataDir, 'brain', hookLockThr.conversationId, '.system_generated', 'logs');
  mkdirSync(stopLogDir, { recursive: true });
  writeFileSync(
    join(stopLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start', created_at: new Date().toISOString() }),
      JSON.stringify({ step_index: 1, type: 'ERROR_MESSAGE', content: 'HTTP 429 rate_limit', created_at: new Date().toISOString() }),
    ].join('\n') + '\n',
    'utf8',
  );
  claimInFlightLockInDb(openStoreDb(), {
    lockKind: 'thread_fallback',
    lockKey: `${hookLockThr.threadId}:hop:1`,
    ownerPid: process.pid,
    ownerKind: 'test_lock',
    ttlMs: 30_000,
  });
  const callbacksBeforeStop = mockLs.callbacks.length;
  const stopScript = join(REPO_ROOT, 'scripts', 'hook-handler.mjs');
  const stopOutLock = spawnSync(process.execPath, [stopScript, 'Stop'], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId: hookLockThr.conversationId,
      transcriptPath: join(stopLogDir, 'transcript.jsonl'),
      terminationReason: 'NO_TOOL_CALL',
    }),
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(stopOutLock.status, 0);
  assert.equal(mockLs.callbacks.length, callbacksBeforeStop, 'P1-6: Stop hook must NOT sync completion when lock_contended');
  assert.equal(queryThreadById(openStoreDb(), hookLockThr.threadId)?.lastCompletedAt || '', '');

  // P1-6 catch CAS guard when LS is unreachable & thread is already exhausted
  mockLs.server.close();
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  resetLsEndpointCache();
  updateThreadFieldsOptimistic(openStoreDb(), agyExhThr.threadId, (f) => {
    f._fallbackPlan = { enabled: false, currentHopIndex: 0, chain: [] };
    return f;
  });
  const stopLogDirExh = join(env.appDataDir, 'brain', agyExhThr.conversationId, '.system_generated', 'logs');
  mkdirSync(stopLogDirExh, { recursive: true });
  writeFileSync(
    join(stopLogDirExh, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start', created_at: new Date().toISOString() }),
      JSON.stringify({ step_index: 1, type: 'ERROR_MESSAGE', content: 'HTTP 429 rate_limit', created_at: new Date().toISOString() }),
    ].join('\n') + '\n',
    'utf8',
  );
  const stopOutExh = spawnSync(process.execPath, [stopScript, 'Stop'], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId: agyExhThr.conversationId,
      transcriptPath: join(stopLogDirExh, 'transcript.jsonl'),
      terminationReason: 'NO_TOOL_CALL',
    }),
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(stopOutExh.status, 0);
  const agyAfterStopExh = queryThreadById(openStoreDb(), agyExhThr.threadId);
  assert.equal(agyAfterStopExh.fallbackInfo?.exhausted, true, 'P1-6: catch CAS guard must preserve exhausted state');
  assert.equal(agyAfterStopExh.lastCompletedAt || '', '');

  // 6. P2-1: AGY non-fallbackable terminal guardrail disables _fallbackPlan so syncThreads unblocks auto-sync
  const mockLs2 = await startMockLsServer(t, {
    models: [{ modelId: 'gemini-pro', modelOrAlias: { model: 'MODEL_PRO' }, label: 'Gemini Pro', isRecommended: true }],
  });
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
    fallbacks: {
      modes: { readonly: { engine: 'codex', model: 'gpt-5.4', effort: 'high' } },
      global: null,
    },
  });
  const p21Thr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    title: 'P2-1 AGY Unblock AutoSync',
    taskPrompt: 'Test non-fallbackable unblock.',
    threadType: 'readonly',
    createWorktree: false,
  });
  const p21LogDir = join(env.appDataDir, 'brain', p21Thr.conversationId, '.system_generated', 'logs');
  mkdirSync(p21LogDir, { recursive: true });
  writeFileSync(
    join(p21LogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start', created_at: new Date().toISOString() }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        response: 'Already analyzed most files before hitting a non-retryable script syntax error.',
        created_at: new Date().toISOString(),
      }),
      JSON.stringify({ step_index: 2, type: 'ERROR_MESSAGE', content: 'Syntax error at line 503', created_at: new Date().toISOString() }),
    ].join('\n') + '\n',
    'utf8',
  );
  mockLs2.convStates.set(p21Thr.conversationId, {
    id: p21Thr.conversationId,
    state: { runState: 'RUN_STATE_IDLE' },
    annotations: {},
  });
  await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-r1b',
    backgroundSideEffects: false,
  });
  const p21After = queryThreadById(openStoreDb(), p21Thr.threadId, { includeTaskPrompt: true });
  assert.equal(p21After.engine, 'antigravity');
  assert.equal(p21After._fallbackPlan?.enabled, false, 'P2-1: terminal guardrail persists enabled=false');
  assert.ok(p21After.notifiedCoordinatorAt || mockLs2.callbacks.length > 0, 'P2-1: syncThreads must unblock coordinator completion sync');
});
