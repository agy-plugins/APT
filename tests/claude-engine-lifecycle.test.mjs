import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { createClaudeEngineAdapter } from '../lib/engines/claude-engine.mjs';
import { getClaudeEventsPath, resetClaudeEventsCache } from '../lib/engines/claude-events.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  cancelThread,
  dispatchThread,
  executeTaskDossierAction,
  getEffectiveSettings,
  getThreadContextDetailForScope,
  getThreadMessages,
  hasNewUserTurnAfterCancel,
  isClaudeThreadProcessRunning,
  loadRegistry,
  loadSettings,
  manageTasks,
  mutateRegistry,
  normalizeKey,
  saveRegistry,
  saveSettings,
  saveSettingsWithFastResponse,
  sendThreadMessage,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';
import { buildStallAlertMessage, patrolProjectScope } from '../lib/watchdog.mjs';

function makeIsolatedEnv(t, prefix = 'pt-claude-life-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const claudeDir = join(tempRoot, '.claude');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CLAUDE_CONFIG_DIR',
  ];
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;

  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetClaudeProbeCache();
  resetClaudeEventsCache();

  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({ model: 'claude-sonnet-4-6' }),
    'utf8',
  );

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetClaudeProbeCache();
    resetClaudeEventsCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, claudeDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['branch', '-M', 'dev'], { cwd: repoDir, stdio: 'ignore' });
}

function createMockClaudeScript(dir, { filename = 'mock-claude.mjs', logFile = '', behavior = 'normal' } = {}) {
  const scriptPath = join(dir, filename);
  const actualLog = logFile || join(dir, 'mock-claude-invocations.jsonl');
  const script = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const rec = {
    args,
    input: input.trim(),
    hasClaudeCodeEnv: 'CLAUDECODE' in process.env,
    at: new Date().toISOString(),
  };
  appendFileSync(${JSON.stringify(actualLog)}, JSON.stringify(rec) + '\\n');
  if (${JSON.stringify(behavior)} === 'hang') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-hang-9999', model: 'claude-sonnet-4-6' }));
    setTimeout(() => process.exit(0), 25000);
    return;
  }
  if (${JSON.stringify(behavior)} === 'crash_turn1') {
    const flagFile = ${JSON.stringify(actualLog)} + '.turn1-done';
    if (!existsSync(flagFile)) {
      writeFileSync(flagFile, '1', 'utf8');
      process.stderr.write('simulated crash without init');
      process.exit(1);
    }
  }
  if (${JSON.stringify(behavior)} === 'fail') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-fail-7777', model: 'claude-opus-4-6' }));
    process.stderr.write('Execution failed severely');
    process.exit(2);
  }
  if (${JSON.stringify(behavior)} === 'dossier') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-doss-1111', model: 'claude-haiku-4-5' }));
    const dossierOut = [
      'Completed refresh.',
      '<!-- APT_TASK_DOSSIER_BEGIN -->',
      '# Dossier Updated',
      '- Progress: verified',
      '<!-- APT_TASK_DOSSIER_END -->',
    ].join('\\n');
    console.log(JSON.stringify({
      type: 'assistant',
      message: { id: 'msg_d', model: 'claude-haiku-4-5', content: [{ type: 'text', text: dossierOut }], usage: { input_tokens: 100, output_tokens: 50 } },
    }));
    console.log(JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: 'sess-doss-1111',
      result: dossierOut,
      total_cost_usd: 0.003,
      usage: { input_tokens: 100, output_tokens: 50 },
    }));
    process.exit(0);
  }
  const resumeIdx = args.indexOf('--resume');
  const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : 'sess-claude-turn1';
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6[1m]' }));
  console.log(JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg_' + sid,
      model: 'claude-sonnet-4-6[1m]',
      content: [
        { type: 'tool_use', id: 'tu_todo', name: 'TodoWrite', input: { todos: [{ content: 'Implement fix', status: 'completed' }] } },
        { type: 'text', text: 'Working summary\\n\\n### 线程总结\\n已完成 Claude Code Mock 回合。' },
      ],
      usage: { input_tokens: 400, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 80 },
    },
  }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: sid,
    total_cost_usd: 0.012,
    result: '### 线程总结\\n已完成 Claude Code Mock 回合。',
    usage: { input_tokens: 400, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 80 },
    modelUsage: { 'claude-sonnet-4-6[1m]': { contextWindow: 1000000 } },
  }));
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return { scriptPath, logPath: actualLog };
}

async function waitForCondition(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  return predicate();
}

test('settings.claude & top-level defaultEngines bidirectional sync, project overrides, and selective resets', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-claude-settings-');
  const repoDir = join(env.tempRoot, 'repo');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  saveSettings({
    scope: 'global',
    section: 'models',
    defaultEngines: { worktree: 'claude', readonly: 'codex', review: 'claude' },
    claude: {
      binaryPath: '/usr/local/bin/claude',
      defaultModel: 'claude-sonnet-4-6[1m]',
      defaultEffort: 'high',
      worktreePermissionMode: 'acceptEdits',
      modeModels: {
        worktree: { model: 'claude-opus-4-6', effort: 'max' },
        review: { model: 'claude-sonnet-4-6', effort: 'high' },
      },
    },
  });

  let loaded = loadSettings();
  assert.deepEqual(loaded.defaultEngines, { worktree: 'claude', readonly: 'codex', review: 'claude' });
  assert.deepEqual(loaded.codex.defaultEngines, { worktree: 'claude', readonly: 'codex', review: 'claude' });
  assert.equal(loaded.claude.binaryPath, '/usr/local/bin/claude');
  assert.equal(loaded.claude.worktreePermissionMode, 'acceptEdits');
  assert.equal(loaded.claude.modeModels.worktree.model, 'claude-opus-4-6');
  assert.equal(loaded.claude.modeModels.worktree.effort, 'max');

  // Legacy codex.defaultEngines write still syncs to top-level defaultEngines
  await saveSettingsWithFastResponse({
    scope: 'project',
    workspaceKey: key,
    workspacePath: repoDir,
    codex: { defaultEngines: { worktree: 'claude', readonly: 'antigravity' } },
    claude: { worktreePermissionMode: 'auto', modeModels: { review: { model: 'haiku', effort: 'low' } } },
  });
  let eff = await getEffectiveSettings({ workspaceKey: key, workspacePath: repoDir, fast: true });
  assert.equal(eff.hasClaudeProjectOverride, true);
  assert.equal(eff.defaultEngines.worktree, 'claude');
  assert.equal(eff.defaultEngines.readonly, 'antigravity');
  assert.equal(eff.defaultEngines.review, 'claude');
  assert.equal(eff.claude.worktreePermissionMode, 'auto');
  assert.equal(eff.claude.modeModels.review.model, 'haiku');

  // Resetting claude_runtime strips binaryPath/permissionMode without clearing modeModels or defaultEngines
  saveSettings({ scope: 'global', section: 'claude_runtime', reset: true });
  loaded = loadSettings();
  assert.equal(loaded.claude.binaryPath, '');
  assert.equal(loaded.claude.worktreePermissionMode, 'bypassPermissions');
  assert.equal(loaded.claude.modeModels.worktree.model, 'claude-opus-4-6');
  assert.equal(loaded.defaultEngines.worktree, 'claude');

  // Resetting section: 'codex' keeps 'claude' defaultEngine selections intact
  saveSettings({ scope: 'global', section: 'codex', reset: true });
  loaded = loadSettings();
  assert.equal(loaded.defaultEngines.readonly, 'antigravity');
  assert.equal(loaded.defaultEngines.worktree, 'claude');
  assert.equal(loaded.defaultEngines.review, 'claude');

  // Resetting section: 'models' clears defaults, defaultEngines, and modeModels while keeping claude runtime
  saveSettings({
    scope: 'global',
    claude: { worktreePermissionMode: 'acceptEdits', binaryPath: '/opt/claude' },
  });
  saveSettings({ scope: 'global', section: 'models', reset: true });
  loaded = loadSettings();
  assert.deepEqual(loaded.defaultEngines, { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' });
  assert.equal(loaded.claude.modeModels.worktree.model, '');
  assert.equal(loaded.claude.binaryPath, '/opt/claude');
  assert.equal(loaded.claude.worktreePermissionMode, 'acceptEdits');
});

test('dispatchThread(claude) -> completion sync -> follow-up (--resume + image) -> context detail -> archiveThread lifecycle', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-claude-full-');
  const repoDir = join(env.tempRoot, 'repo');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);
  const { scriptPath, logPath } = createMockClaudeScript(env.tempRoot, { behavior: 'normal' });

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-claude-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] ClaudeTest',
    directiveVersion: 23,
  };
  saveRegistry(reg);

  saveSettings({
    scope: 'global',
    claude: { binaryPath: scriptPath, worktreePermissionMode: 'bypassPermissions' },
    defaultEngines: { worktree: 'claude', review: 'claude', readonly: 'claude' },
  });

  // 1. Dispatch worktree thread (uses Settings default engine = 'claude')
  const dispatched = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-claude-1',
    title: 'Implement Claude Feature',
    taskPrompt: 'Add new helper and test.',
    threadType: 'worktree',
    createWorktree: true,
    model: 'claude-sonnet-4-6[1m]@high',
  });
  assert.equal(dispatched.engine, 'claude');
  assert.equal(dispatched.conversationId, `claude:${dispatched.threadId}`);
  assert.equal(dispatched.claude.permissionMode, 'bypassPermissions');
  assert.equal(dispatched.claude.effort, 'high');
  assert.equal(existsSync(dispatched.worktreePath), true);

  // Wait for background mock exit to flush DB
  const completedThread = await waitForCondition(() => {
    const r = loadRegistry({ bypassCache: true });
    const th = r.threads[dispatched.threadId];
    return th && th.runState === 'RUN_STATE_IDLE' && th.claude?.sessionId ? th : null;
  });
  assert.ok(completedThread, 'Claude turn 1 must transition to IDLE with sessionId');
  assert.equal(completedThread.claude.sessionId, 'sess-claude-turn1');
  assert.equal(completedThread.claude.abnormalExit, false);
  assert.ok(completedThread.lastSummary.includes('Claude Code Mock'));

  // 2. Context detail reflects Anthropic costUsd & cacheWriteTokens
  const ctxDetail = await getThreadContextDetailForScope({
    threadId: dispatched.threadId,
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-claude-1',
  });
  assert.equal(ctxDetail.ok, true);
  assert.equal(ctxDetail.engine, 'claude');
  assert.equal(ctxDetail.context.maxTokens, 1_000_000);
  assert.equal(ctxDetail.totals.costUsd, 0.012);
  assert.equal(ctxDetail.totals.cacheWriteTokens, 100);

  // 3. Reject non-image PDF attachment immediately against Claude engine rules (fail-closed MIME check)
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: dispatched.threadId,
        coordinatorId: 'conv-coord-claude-1',
        workspacePath: repoDir,
        message: 'Check PDF',
        attachments: [
          {
            kind: 'file',
            name: 'doc.pdf',
            mimeType: 'application/pdf',
            dataBase64: Buffer.from('%PDF-1.4\n').toString('base64'),
          },
        ],
      }),
    /Claude|image|only supports/i,
  );

  // 4. Send follow-up with PNG attachment -> resumes sess-claude-turn1 + stream-json stdin
  await sendThreadMessage({
    threadId: dispatched.threadId,
    coordinatorId: 'conv-coord-claude-1',
    workspacePath: repoDir,
    message: 'Inspect screenshot too',
    reasoningEffort: 'max',
    attachments: [
      {
        kind: 'image',
        name: 'ui.png',
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    ],
  });

  await waitForCondition(() => {
    const r = loadRegistry({ bypassCache: true });
    const th = r.threads[dispatched.threadId];
    return th && th.claude?.turnSeq === 2 && th.runState === 'RUN_STATE_IDLE';
  });

  const logs = readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(logs.length, 2);
  assert.equal(logs[0].hasClaudeCodeEnv, false);
  assert.ok(logs[1].args.includes('--resume'));
  assert.equal(logs[1].args[logs[1].args.indexOf('--resume') + 1], 'sess-claude-turn1');
  assert.ok(logs[1].args.includes('--input-format'));
  assert.equal(logs[1].args[logs[1].args.indexOf('--effort') + 1], 'max');
  const streamInput = JSON.parse(logs[1].input);
  assert.equal(streamInput.type, 'user');
  assert.equal(streamInput.message.content[0].source.media_type, 'image/png');

  const msgs = await getThreadMessages({
    threadId: dispatched.threadId,
    coordinatorId: 'conv-coord-claude-1',
    workspacePath: repoDir,
  });
  assert.ok(msgs.items.length >= 2);

  // 5. Readonly dispatch locks --permission-mode dontAsk --tools Read,Grep,Glob even if caller passes permissionMode override
  const ro = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-claude-1',
    title: 'Security Audit',
    taskPrompt: 'Read codebase safely.',
    threadType: 'readonly',
    createWorktree: false,
    engine: 'claude',
    permissionMode: 'bypassPermissions',
  });
  await waitForCondition(() => {
    const r = loadRegistry({ bypassCache: true });
    return r.threads[ro.threadId]?.runState === 'RUN_STATE_IDLE';
  });
  const logsAfterRo = readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const roArgs = logsAfterRo[logsAfterRo.length - 1].args;
  assert.equal(roArgs[roArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(roArgs[roArgs.indexOf('--tools') + 1], 'Read,Grep,Glob');

  // Archive thread cleans up worktree
  await archiveThread({
    threadId: dispatched.threadId,
    coordinatorId: 'conv-coord-claude-1',
    workspacePath: repoDir,
    removeWorktree: true,
    deleteBranch: true,
    forceWorktree: true,
  });
  assert.equal(loadRegistry({ bypassCache: true }).threads[dispatched.threadId].archived, true);
});

test('claude Turn 1 crash fallback without sessionId + missing worktree rejection + cancelThread process tree kill', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-claude-cancel-');
  const repoDir = join(env.tempRoot, 'repo');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-c2',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] CrashTest',
    directiveVersion: 23,
  };
  saveRegistry(reg);

  // Part A: Turn 1 crashes without emitting session_id -> Turn 2 falls back cleanly without --resume
  const { scriptPath: crashScript, logPath: crashLog } = createMockClaudeScript(env.tempRoot, {
    filename: 'mock-crash.mjs',
    logFile: join(env.tempRoot, 'crash.jsonl'),
    behavior: 'crash_turn1',
  });
  saveSettings({ scope: 'global', claude: { binaryPath: crashScript } });

  const t1 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-c2',
    title: 'Recoverable Crash',
    taskPrompt: 'Initial instruction to keep.',
    engine: 'claude',
  });
  await waitForCondition(() => {
    const th = loadRegistry({ bypassCache: true }).threads[t1.threadId];
    return th && th.runState === 'RUN_STATE_IDLE' && th.claude?.abnormalExit === true;
  });

  await sendThreadMessage({
    threadId: t1.threadId,
    coordinatorId: 'conv-coord-c2',
    workspacePath: repoDir,
    message: 'Retry now',
  });
  const recovered = await waitForCondition(() => {
    const th = loadRegistry({ bypassCache: true }).threads[t1.threadId];
    return th && th.claude?.turnSeq === 2 && th.runState === 'RUN_STATE_IDLE' ? th : null;
  });
  assert.equal(recovered.claude.abnormalExit, false);
  const crashLogs = readFileSync(crashLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(crashLogs[1].args.includes('--resume'), false);
  assert.match(crashLogs[1].input, /Initial instruction to keep/);
  assert.match(crashLogs[1].input, /Retry now/);

  // Remove worktree on disk -> sendThreadMessage must fail closed
  execFileSync('git', ['worktree', 'remove', '--force', t1.worktreePath], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: t1.threadId,
        coordinatorId: 'conv-coord-c2',
        workspacePath: repoDir,
        message: 'Should fail',
      }),
    /worktree|missing|removed/i,
  );

  // Part B: Hang + cancelThread kills process tree cleanly
  const { scriptPath: hangScript } = createMockClaudeScript(env.tempRoot, {
    filename: 'mock-hang.mjs',
    logFile: join(env.tempRoot, 'hang.jsonl'),
    behavior: 'hang',
  });
  saveSettings({ scope: 'global', claude: { binaryPath: hangScript } });

  const tHang = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-c2',
    title: 'Long Claude Task',
    taskPrompt: 'Wait long enough to cancel.',
    engine: 'claude',
    createWorktree: false,
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(isClaudeThreadProcessRunning(loadRegistry({ bypassCache: true }).threads[tHang.threadId]), true);

  const canceled = await cancelThread(
    {
      threadId: tHang.threadId,
      coordinatorId: 'conv-coord-c2',
      workspacePath: repoDir,
    },
    {},
    {},
  );
  assert.equal(canceled.ok, true);
  assert.equal(canceled.canceled, true);
  const afterCancel = loadRegistry({ bypassCache: true }).threads[tHang.threadId];
  assert.equal(afterCancel.runState, 'RUN_STATE_IDLE');
  assert.ok(afterCancel.canceledAt);
  assert.equal(afterCancel.claude.abnormalExit, false);
  assert.equal(hasNewUserTurnAfterCancel(afterCancel), false);
});

test('watchdog claude_process_failed alert + tasks.mjs ephemeral dossier refresh + mcp/server.mjs protocol parity', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-claude-wd-');
  const repoDir = join(env.tempRoot, 'repo');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-wd',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] WatchdogTest',
    directiveVersion: 23,
  };
  saveRegistry(reg);

  // 1. Failing Claude process triggers claude_process_failed alert via Watchdog
  const { scriptPath: failScript } = createMockClaudeScript(env.tempRoot, {
    filename: 'mock-fail.mjs',
    logFile: join(env.tempRoot, 'fail.jsonl'),
    behavior: 'fail',
  });
  saveSettings({ scope: 'global', claude: { binaryPath: failScript } });

  const failedThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-wd',
    title: 'Failing Claude Worker',
    taskPrompt: 'Trigger exit code 2.',
    engine: 'claude',
    createWorktree: false,
  });
  await waitForCondition(() => {
    const th = loadRegistry({ bypassCache: true }).threads[failedThread.threadId];
    return th && th.runState === 'RUN_STATE_IDLE' && th.claude?.abnormalExit === true;
  });

  // Backdate exitedAt to force alert immediately on manual=false / patrol
  mutateRegistry((r) => {
    r.threads[failedThread.threadId].claude.exitedAt = '2026-12-08T00:00:00.000Z';
  });
  const sentAlerts = [];
  const patrolOut = await patrolProjectScope(key, {
    manual: true,
    forceWake: true,
    targetThreadId: failedThread.threadId,
    deps: {
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
      invokeAgentApiSend: async (msg) => {
        sentAlerts.push(msg);
        return { ok: true };
      },
    },
  });
  assert.equal(patrolOut.stalledCount, 1);
  assert.equal(sentAlerts.length, 1);
  assert.match(sentAlerts[0].message, /claude_process_failed/);
  assert.match(sentAlerts[0].message, /Claude Code/);
  assert.match(sentAlerts[0].message, /engine=`claude`/);
  assert.doesNotMatch(sentAlerts[0].message, /conversation:\/\/claude:/);

  const manualMsg = buildStallAlertMessage(
    {
      threadId: failedThread.threadId,
      localId: failedThread.localId,
      engine: 'claude',
      conversationId: failedThread.conversationId,
      stallReason: 'claude_process_failed',
      stalledDurationMs: 60_000,
    },
    'en',
  );
  assert.match(manualMsg, /\(`Claude Code`\)/);
  assert.doesNotMatch(manualMsg, /conversation:\/\/claude:/);

  // 2. tasks.mjs background dossier refresh with engine='claude' passes ephemeral: true (--no-session-persistence)
  const { scriptPath: dossScript, logPath: dossLog } = createMockClaudeScript(env.tempRoot, {
    filename: 'mock-dossier.mjs',
    logFile: join(env.tempRoot, 'dossier.jsonl'),
    behavior: 'dossier',
  });
  saveSettings({ scope: 'global', claude: { binaryPath: dossScript } });

  const createdTask = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-wd',
    title: 'Claude Dossier Task',
  });
  assert.equal(createdTask.ok, true);
  mkdirSync(join(repoDir, '.agents', 'tasks'), { recursive: true });
  writeFileSync(
    join(repoDir, '.agents', 'tasks', `${createdTask.task.localId}.md`),
    '# Initial Dossier\n',
    'utf8',
  );

  const refreshRes = await executeTaskDossierAction({
    action: 'refresh_background',
    taskId: createdTask.task.taskKey,
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-wd',
    engine: 'claude',
  });
  assert.equal(refreshRes.ok, true);
  assert.equal(refreshRes.backgroundRefresh.engine, 'claude');

  await waitForCondition(() => existsSync(dossLog));
  const dossLogs = readFileSync(dossLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(dossLogs[0].args.includes('--no-session-persistence'));
  assert.equal(dossLogs[0].args[dossLogs[0].args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(dossLogs[0].args[dossLogs[0].args.indexOf('--tools') + 1], 'Read,Grep,Glob');

  // 3. mcp/server.mjs protocol verification (tools/list + dispatch_thread + list_threads)
  const serverProc = spawn(process.execPath, [join(REPO_ROOT, 'mcp', 'server.mjs')], {
    cwd: REPO_ROOT,
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let rpcBuf = '';
  const pending = new Map();
  serverProc.stdout.on('data', (chunk) => {
    rpcBuf += chunk.toString('utf8');
    const parts = rpcBuf.split('\n');
    rpcBuf = parts.pop() || '';
    for (const line of parts) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch {
        // ignore non-json
      }
    }
  });
  const callRpc = (id, method, params = {}) =>
    new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => rejectRpc(new Error(`RPC timeout: ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveRpc(msg);
      });
      serverProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await callRpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    const listRes = await callRpc(2, 'tools/list', {});
    const dispatchTool = listRes.result.tools.find((tool) => tool.name === 'dispatch_thread');
    assert.deepEqual(dispatchTool.inputSchema.properties.engine.enum, ['antigravity', 'codex', 'claude']);
    assert.deepEqual(dispatchTool.inputSchema.properties.permissionMode.enum, ['bypassPermissions', 'acceptEdits', 'auto']);

    const mcpDisp = await callRpc(3, 'tools/call', {
      name: 'dispatch_thread',
      arguments: {
        title: 'MCP Claude Thread',
        taskPrompt: 'Summarize repository cleanly.',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-wd',
        createWorktree: false,
        engine: 'claude',
        // P3-1 & P3-4: test permissionMode notice + internal schema-outside keys stripped
        permissionMode: 'bypassPermissions',
        ephemeral: true,
        rawPromptMode: true,
        purpose: 'injected_internal_purpose',
      },
    });
    assert.equal(mcpDisp.result.isError, undefined);
    assert.match(mcpDisp.result.content[0].text, /Claude Code/);
    assert.match(mcpDisp.result.content[0].text, /Engine: `claude`/);
    assert.match(mcpDisp.result.content[0].text, /permissionMode "bypassPermissions" was ignored/);
    assert.doesNotMatch(mcpDisp.result.content[0].text, /conversation:\/\/claude:/);
    const mcpStored = await waitForCondition(() => {
      const th = loadRegistry({ bypassCache: true }).threads[mcpDisp.result.structuredContent.threadId];
      return th && th.runState === 'RUN_STATE_IDLE' ? th : null;
    });
    assert.equal(Boolean(mcpStored.claude?.ephemeral), false);
    assert.equal(mcpStored.purpose, undefined);
    assert.ok(mcpDisp.result.structuredContent.permissionModeNotice);
    const mcpEvents = readFileSync(mcpStored.claude.eventsFile, 'utf8');
    assert.match(mcpEvents, /Worker Thread Assignment:/);

    const mcpList = await callRpc(4, 'tools/call', {
      name: 'list_threads',
      arguments: {
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-wd',
      },
    });
    assert.match(mcpList.result.content[0].text, /`claude`/);
    assert.doesNotMatch(mcpList.result.content[0].text, /conversation:\/\/claude:/);
  } finally {
    serverProc.kill();
  }
});

test('Phase 1.1 hardening: non-Git readonly downgrade, default --effort omission, ephemeral no-resume, and permissionMode notices', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-claude-p11-');
  const plainDir = join(env.tempRoot, 'non-git-workspace');
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, 'README.md'), '# Plain workspace\n', 'utf8');
  const gitRepoDir = join(env.tempRoot, 'git-workspace');
  initGitRepo(gitRepoDir);

  const plainKey = normalizeKey(plainDir);
  const gitKey = normalizeKey(gitRepoDir);
  const reg = loadRegistry();
  reg.coordinators[plainKey] = {
    key: plainKey,
    conversationId: 'conv-coord-plain',
    workspacePath: plainDir,
    repoRoot: '',
    title: '[Coordinator] PlainWS',
    directiveVersion: 23,
  };
  reg.coordinators[gitKey] = {
    key: gitKey,
    conversationId: 'conv-coord-git',
    workspacePath: gitRepoDir,
    repoRoot: gitRepoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] GitWS',
    directiveVersion: 23,
  };
  saveRegistry(reg);

  const { scriptPath, logPath } = createMockClaudeScript(env.tempRoot, {
    filename: 'mock-claude-p11.mjs',
    logFile: join(env.tempRoot, 'p11-calls.jsonl'),
    behavior: 'turn1_turn2',
  });
  saveSettings({
    scope: 'global',
    claude: { binaryPath: scriptPath },
  });

  // 1. P1-2 + P2-3 + P3-1: Non-Git workspace with createWorktree=true MUST downgrade to strict readonly and omit --effort by default
  const plainDispatched = await dispatchThread({
    workspacePath: plainDir,
    coordinatorId: 'conv-coord-plain',
    title: 'Non-Git Task',
    taskPrompt: 'Inspect workspace safely.',
    threadType: 'worktree',
    createWorktree: true,
    engine: 'claude',
    permissionMode: 'bypassPermissions',
  });
  assert.equal(plainDispatched.claude.isWorktree, false);
  assert.equal(plainDispatched.claude.permissionMode, 'dontAsk');
  assert.equal(plainDispatched.claude.effort, '');
  assert.match(plainDispatched.permissionModeNotice, /bypassPermissions.*ignored/i);

  await waitForCondition(() => {
    const r = loadRegistry({ bypassCache: true });
    return r.threads[plainDispatched.threadId]?.runState === 'RUN_STATE_IDLE';
  });
  let logs = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const plainArgs = logs[0].args;
  assert.equal(plainArgs[plainArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(plainArgs[plainArgs.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(plainArgs[plainArgs.indexOf('--setting-sources') + 1], 'user');
  assert.ok(plainArgs.includes('--strict-mcp-config'));
  assert.equal(plainArgs[plainArgs.indexOf('--disallowedTools') + 1], 'mcp__*');
  assert.equal(plainArgs.includes('--effort'), false, 'Default dispatch without configured effort MUST omit --effort');

  // 2. P2-3 + P2-4: Explicit effort emits --effort; ephemeral session refuses --resume even when Turn 1 emitted session_id
  const ephDispatched = await dispatchThread({
    workspacePath: gitRepoDir,
    coordinatorId: 'conv-coord-git',
    title: 'Ephemeral Summary Thread',
    taskPrompt: 'Original ephemeral instruction.',
    threadType: 'worktree',
    createWorktree: true,
    engine: 'claude',
    reasoningEffort: 'medium',
    ephemeral: true,
  });
  assert.equal(ephDispatched.claude.ephemeral, true);
  assert.equal(ephDispatched.claude.effort, 'medium');

  await waitForCondition(() => {
    const r = loadRegistry({ bypassCache: true });
    return r.threads[ephDispatched.threadId]?.runState === 'RUN_STATE_IDLE';
  });
  logs = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logs[1].args[logs[1].args.indexOf('--effort') + 1], 'medium');
  assert.ok(logs[1].args.includes('--no-session-persistence'));

  await sendThreadMessage({
    threadId: ephDispatched.threadId,
    coordinatorId: 'conv-coord-git',
    workspacePath: gitRepoDir,
    message: 'Follow up on ephemeral thread.',
  });
  await waitForCondition(() => {
    const r = loadRegistry({ bypassCache: true });
    const th = r.threads[ephDispatched.threadId];
    return th && th.claude?.turnSeq === 2 && th.runState === 'RUN_STATE_IDLE';
  });
  logs = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logs[2].args.includes('--resume'), false, 'ephemeral session MUST NOT invoke --resume');
  assert.ok(logs[2].args.includes('--no-session-persistence'));
  assert.match(logs[2].input, /Original ephemeral instruction/);
  assert.match(logs[2].input, /Follow up on ephemeral thread/);

  // 3. P3-1: Non-Claude engine records permissionModeNotice without escalating privileges
  const codexDispatched = await dispatchThread({
    workspacePath: gitRepoDir,
    coordinatorId: 'conv-coord-git',
    title: 'Codex Ignoring Claude PermissionMode',
    taskPrompt: 'Run codex check.',
    createWorktree: false,
    engine: 'codex',
    permissionMode: 'bypassPermissions',
    codexDeps: {
      binaryPath: process.execPath,
      spawnTurnFn: ({ onExit }) => {
        setTimeout(() => onExit && onExit(0, null), 20);
        return { pid: 999912, threadId: '' };
      },
    },
  });
  assert.equal(codexDispatched.engine, 'codex');
  assert.match(codexDispatched.permissionModeNotice, /ignored on engine "codex"/i);
  await waitForCondition(() => {
    const r = loadRegistry({ bypassCache: true });
    return r.threads[codexDispatched.threadId]?.runState === 'RUN_STATE_IDLE';
  });
});

test('Phase 1.2 P2-A/P3-a: misrouted repo subdir or non-Git worktreePath and omitted isWorktree fail closed to readonly', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-claude-p2a-');
  const gitRepoDir = join(env.tempRoot, 'main-git-repo');
  initGitRepo(gitRepoDir);
  const libSubdir = join(gitRepoDir, 'lib');
  mkdirSync(libSubdir, { recursive: true });
  writeFileSync(join(libSubdir, 'mod.mjs'), 'export const x = 1;\n', 'utf8');

  const externalNonGit = join(env.tempRoot, 'outside-nongit');
  mkdirSync(externalNonGit, { recursive: true });

  const separateClone = join(env.tempRoot, 'separate-clone');
  initGitRepo(separateClone);

  const key = normalizeKey(gitRepoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-p2a',
    workspacePath: gitRepoDir,
    repoRoot: gitRepoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] P2AGuard',
    directiveVersion: 23,
  };
  saveRegistry(reg);

  const { scriptPath, logPath } = createMockClaudeScript(env.tempRoot, {
    filename: 'mock-claude-p2a.mjs',
    logFile: join(env.tempRoot, 'p2a-calls.jsonl'),
    behavior: 'turn1_turn2',
  });
  saveSettings({
    scope: 'global',
    claude: { binaryPath: scriptPath },
  });

  const assertStrictReadonlyCliArgs = (args) => {
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--disallowedTools') + 1], 'mcp__*');
  };

  for (const [idx, [label, badWtPath]] of [
    ['main-repo lib subdir', libSubdir],
    ['external non-Git dir', externalNonGit],
    ['separate repo .git dir', separateClone],
  ].entries()) {
    const res = await dispatchThread({
      workspacePath: gitRepoDir,
      coordinatorId: 'conv-coord-p2a',
      title: `Bad worktreePath (${label})`,
      taskPrompt: 'Inspect files read-only.',
      threadType: 'worktree',
      createWorktree: true,
      worktreePath: badWtPath,
      engine: 'claude',
      permissionMode: 'bypassPermissions',
    });
    assert.equal(res.claude.isWorktree, false, `${label}: MUST downgrade isWorktree to false`);
    assert.equal(res.claude.permissionMode, 'dontAsk', `${label}: MUST force dontAsk`);
    assert.match(res.permissionModeNotice, /bypassPermissions.*ignored/i);
    await waitForCondition(() => {
      const th = loadRegistry({ bypassCache: true }).threads[res.threadId];
      return th && th.runState === 'RUN_STATE_IDLE';
    });
    const logs = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assertStrictReadonlyCliArgs(logs[idx].args);
  }

  // P3-a: Direct claudeAdapter.dispatch() omitting isWorktree defaults to false (fail-closed)
  const directCaptured = [];
  const directAdapter = createClaudeEngineAdapter({
    resolveClaudeExecutable: () => ({
      found: true,
      executablePath: scriptPath,
      version: '2.1.0',
      spawnTarget: {
        command: process.execPath,
        prefixArgs: [scriptPath],
        unwrapReason: 'direct_mjs',
      },
    }),
    spawnClaudeTurn: ({ args }) => {
      directCaptured.push(args);
      return { pid: 0 };
    },
    isPidAlive: () => false,
  });
  const directOut = await directAdapter.dispatch({
    threadId: 'pt-direct-p3a-1',
    threadType: 'worktree',
    createWorktree: true,
    workDir: gitRepoDir,
    fullPrompt: 'Inspect directly.',
    permissionMode: 'bypassPermissions',
  });
  assert.equal(directOut.claude.isWorktree, false);
  assert.equal(directOut.claude.permissionMode, 'dontAsk');
  assertStrictReadonlyCliArgs(directCaptured[0]);
});
