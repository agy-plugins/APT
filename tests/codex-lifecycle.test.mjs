import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { openStoreDb, queryCompletionSyncLocksByThread } from '../lib/db.mjs';
import { resetCodexProbeCache } from '../lib/engines/codex-client.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  cancelThread,
  dispatchThread,
  getEffectiveSettings,
  getThreadMessages,
  isArchivableWorktreeThread,
  isCodexThreadProcessRunning,
  loadRegistry,
  loadSettings,
  markThreadRead,
  mutateRegistry,
  normalizeKey,
  rebindCoordinator,
  saveRegistry,
  saveSettings,
  saveSettingsWithFastResponse,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
  updateProjectMemory,
} from '../lib/store.mjs';
import {
  assertCodexWorktreeAvailableForFollowUp,
  createCodexEngineAdapter,
} from '../lib/engines/index.mjs';
import { getCodexEventsPath, parseCodexThreadTimeline } from '../lib/engines/codex-events.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';
import { patrolProjectScope } from '../lib/watchdog.mjs';

function makeEnv(t, prefix = 'pt-codex-life-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const codexHome = join(tempRoot, '.codex');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CODEX_HOME',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CODEX_HOME = codexHome;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetCodexProbeCache();

  // Offline models catalog & config.toml (no secrets/auth.json needed)
  writeFileSync(
    join(codexHome, 'config.toml'),
    'model = "gpt-5.4"\nmodel_reasoning_effort = "medium"\n',
    'utf8',
  );
  writeFileSync(
    join(codexHome, 'models_cache.json'),
    JSON.stringify({
      models: [
        {
          slug: 'gpt-5.4',
          display_name: 'GPT-5.4',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
          context_window: 272000,
          auto_compact_token_limit: 244800,
          visibility: 'list',
          priority: 0,
        },
        {
          slug: 'gpt-5.4-mini',
          display_name: 'GPT-5.4-Mini',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
          context_window: 200000,
          auto_compact_token_limit: 180000,
          visibility: 'list',
          priority: 1,
        },
      ],
    }),
    'utf8',
  );

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetCodexProbeCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, codexHome };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Codex Demo Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

function writeMockAgentApi(tempRoot, logFile) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ at: new Date().toISOString(), args }) + '\\n');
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
  return shFile;
}

function writeMockCodexCli(tempRoot, invocationLog) {
  const jsFile = join(tempRoot, 'mock-codex-cli.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.173.0\\n');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  process.stderr.write('Logged in using ChatGPT\\n');
  process.exit(0);
}

let promptText = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  promptText += chunk;
}

let outputFile = '';
for (let i = 0; i < argv.length; i++) {
  if ((argv[i] === '-o' || argv[i] === '--output-last-message') && i + 1 < argv.length) {
    outputFile = argv[i + 1];
  }
}

appendFileSync(
  ${JSON.stringify(invocationLog)},
  JSON.stringify({
    cwd: process.cwd(),
    argv,
    stdinBytes: Buffer.byteLength(promptText, 'utf8'),
    hasChineseMemory: promptText.includes('全局硬红线') || promptText.includes('codex-notes'),
    promptPreview: promptText.slice(0, 120),
  }) + '\\n',
  'utf8',
);

const sessionId = '019cf001-aaaa-7bbb-cccc-1234567890ab';
const isResume = argv[0] === 'exec' && argv[1] === 'resume';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

emit({ type: 'thread.started', thread_id: sessionId });
emit({ type: 'turn.started' });

if (promptText.includes('[FAIL_EXIT_1]')) {
  emit({ type: 'turn.failed', error: { message: 'Simulated upstream model failure' } });
  process.exit(1);
}

if (promptText.includes('[SILENT_CRASH]')) {
  process.stderr.write('Fatal simulated crash without turn.completed\\n');
  process.exit(2);
}

if (promptText.includes('[SLEEP]')) {
  emit({
    type: 'item.started',
    item: { id: 'item_sleep', type: 'command_execution', command: 'node -e "sleep"', status: 'in_progress' },
  });
  setTimeout(() => {
    process.exit(0);
  }, 60000);
} else {
  const replyText = isResume
    ? 'Follow-up turn completed via Codex exec resume.\\n\\n### 线程总结\\n- 已基于已有会话恢复上下文并完成追问。'
    : 'Initial Codex CLI worktree turn completed.\\n\\n### 线程总结\\n- 已在隔离 Worktree 内完成任务。';

  emit({
    type: 'item.completed',
    item: {
      id: 'item_todo_1',
      type: 'todo_list',
      items: [
        { text: 'Inspect worktree rules and memory', completed: true },
        { text: 'Execute task steps', completed: true },
      ],
    },
  });
  emit({
    type: 'item.completed',
    item: {
      id: 'item_cmd_1',
      type: 'command_execution',
      command: 'node --version',
      aggregated_output: process.version + '\\n',
      exit_code: 0,
      status: 'completed',
    },
  });
  emit({
    type: 'item.completed',
    item: {
      id: 'item_msg_1',
      type: 'agent_message',
      text: replyText,
    },
  });
  if (outputFile) {
    mkdirSync(dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, replyText, 'utf8');
  }
  emit({
    type: 'turn.completed',
    usage: { input_tokens: 1500, cached_input_tokens: 300, output_tokens: 420 },
  });
  process.exit(0);
}
`,
    'utf8',
  );

  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'codex.cmd');
    writeFileSync(
      cmdFile,
      `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`,
      'utf8',
    );
    return cmdFile;
  }
  return jsFile;
}

function seedCoordinator(repoDir, coordId = 'coord-codex-1') {
  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: coordId,
    projectId: 'proj-codex-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] Codex Demo',
    createdAt: new Date().toISOString(),
  };
  saveRegistry(reg);
  return key;
}

async function waitFor(fn, { timeoutMs = 6000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function readAgentApiLog(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function parseAgentApiMessage(args) {
  if (!Array.isArray(args) || args.length === 0) return '';
  return String(args[args.length - 1] || '');
}

test('Issue #27 Codex lifecycle: Worktree + memory injection + >12KB Chinese stdin + callback + exec resume', async (t) => {
  const { tempRoot, stateDir } = makeEnv(t, 'pt-codex-wt-');
  const repoDir = join(tempRoot, 'demo-repo');
  initGitRepo(repoDir);
  const key = seedCoordinator(repoDir);

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const mockCodexBin = writeMockCodexCli(tempRoot, codexLog);

  const settings = loadSettings();
  settings.codex.binaryPath = mockCodexBin;
  saveSettings(settings);

  // Add thin-index memory & topic file so dispatch_thread recommends & syncs them into the worktree
  await updateProjectMemory({
    workspacePath: repoDir,
    mode: 'replace',
    content: '# Thin Index\n\n## 全局硬红线\n- Keep zero deps.\n',
  });
  await updateProjectMemory({
    workspacePath: repoDir,
    mode: 'replace',
    topic: 'codex-notes',
    title: 'Codex Adapter Notes',
    keywords: ['codex', 'stdin', 'worktree'],
    summary: 'Codex worktree & stdin contract',
    content: 'Use shell: false and pass long prompts over stdin.',
  });

  // >12KB multiline Chinese prompt to surpass Windows 8191 cmd length limits safely via stdin
  const bigChineseBody = Array.from(
    { length: 240 },
    (_, i) => `第${i + 1}条测试需求：请校验 codex-notes 专题规范与隔离分支行为，不得修改主仓库。`,
  ).join('\n');
  assert.ok(Buffer.byteLength(bigChineseBody, 'utf8') > 12288);

  const dispatched = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-codex-1',
    title: '实现 Codex CLI 隔离 Worktree 调度',
    taskPrompt: bigChineseBody,
    threadType: 'worktree',
    createWorktree: true,
    engine: 'codex',
    reasoningEffort: 'high',
    model: 'gpt-5.4',
  });

  assert.equal(dispatched.engine, 'codex');
  assert.equal(dispatched.conversationId, `codex:${dispatched.threadId}`);
  assert.equal(dispatched.engineCapabilities.openInMain, false);
  assert.equal(dispatched.engineCapabilities.inlinePreview, true);
  assert.equal(dispatched.engineCapabilities.followUp, true);
  assert.equal(dispatched.engineCapabilities.cancel, true);
  assert.equal(dispatched.codex.sandboxMode, 'workspace-write');
  assert.ok(dispatched.worktreePath && existsSync(dispatched.worktreePath));
  assert.ok(existsSync(join(dispatched.worktreePath, '.agents', 'rules', 'worker-thread-context.md')));
  assert.ok(existsSync(join(dispatched.worktreePath, '.agents', 'memory', 'codex-notes.md')));

  // Wait for mock codex process exit + handleCodexTurnExit + Coordinator callback
  const syncedMsgEntries = await waitFor(() => {
    const entries = readAgentApiLog(agentApiLog);
    return entries.length >= 1 ? entries : null;
  }, { label: 'Codex completion callback to Coordinator' });

  const firstCallback = parseAgentApiMessage(syncedMsgEntries[0].args);
  assert.match(firstCallback, /\[THREAD_COMPLETION_SYNC\]/);
  assert.match(firstCallback, /Codex CLI/);
  assert.ok(!firstCallback.includes('conversation://codex:'));

  // Verify codex CLI received expected flags & >12KB prompt via stdin in the isolated worktree cwd
  const invocations1 = readFileSync(codexLog, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(invocations1.length, 1);
  assert.equal(normalizeKey(invocations1[0].cwd), normalizeKey(dispatched.worktreePath));
  assert.ok(invocations1[0].stdinBytes > 12288);
  assert.equal(invocations1[0].hasChineseMemory, true);
  assert.equal(invocations1[0].argv[0], 'exec');
  assert.ok(invocations1[0].argv.includes('--json'));
  assert.ok(invocations1[0].argv.includes('sandbox_mode="workspace-write"'));
  assert.ok(invocations1[0].argv.includes('approval_policy="never"'));
  assert.ok(invocations1[0].argv.includes('model_reasoning_effort="high"'));
  assert.equal(invocations1[0].argv[invocations1[0].argv.length - 1], '-');

  // Wait for handleCodexTurnExit's syncCompletionToCoordinator to persist lastSyncedStepIndex
  await waitFor(() => loadRegistry().threads[dispatched.threadId]?.notifiedCoordinatorAt || null, {
    label: 'notifiedCoordinatorAt persisted',
  });
  const dupSync = await syncCompletionToCoordinator({ threadId: dispatched.threadId, force: false });
  assert.equal(dupSync.synced, false);
  assert.equal(dupSync.reason, 'already_synced');

  // Verify inline getThreadMessages works cleanly with zero LS and maps steps + usage + modelDisplay
  const msgRes = await getThreadMessages({
    threadId: dispatched.displayId,
    workspacePath: repoDir,
    requireScope: true,
    markRead: true,
  });
  assert.equal(msgRes.ok, true);
  assert.equal(msgRes.thread.engine, 'codex');
  assert.equal(msgRes.thread.codex.sessionId, '019cf001-aaaa-7bbb-cccc-1234567890ab');
  assert.equal(msgRes.thread.usage.inputTokens, 1200); // input_tokens (1500) - cached_input_tokens (300)
  assert.equal(msgRes.thread.usage.cacheReadTokens, 300);
  assert.equal(msgRes.thread.usage.outputTokens, 420);
  assert.equal(msgRes.thread.usage.totalTokens, 1920);
  assert.equal(msgRes.thread.usage.contextTokens, 1500);
  assert.ok(
    msgRes.items.some(
      (it) =>
        it.kind === 'trace' &&
        Array.isArray(it.calls) &&
        it.calls.some((c) => c.name === 'command_execution'),
    ),
  );
  assert.ok(
    msgRes.items.some(
      (it) => it.kind === 'assistant' && /Initial Codex CLI worktree turn completed/.test(it.text),
    ),
  );

  // Now test follow-up via exec resume with per-turn model & effort override
  const prevTurn1NotifiedAt = loadRegistry().threads[dispatched.threadId]?.notifiedCoordinatorAt || '';
  const followUpRes = await sendThreadMessage({
    threadId: dispatched.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-codex-1',
    requireScope: true,
    message: '请继续补充边界校验说明',
    model: 'gpt-5.4-mini',
    reasoningEffort: 'low',
  });
  assert.equal(followUpRes.ok, true);
  assert.equal(followUpRes.thread.codex.turnSeq, 2);
  assert.equal(followUpRes.thread.runState, 'RUN_STATE_RUNNING');

  const syncedMsgEntries2 = await waitFor(() => {
    const entries = readAgentApiLog(agentApiLog);
    const curNotified = loadRegistry().threads[dispatched.threadId]?.notifiedCoordinatorAt || '';
    return entries.length >= 2 && curNotified && curNotified !== prevTurn1NotifiedAt ? entries : null;
  }, { label: 'Codex turn 2 resume callback & notifiedCoordinatorAt persisted' });

  const invocations2 = readFileSync(codexLog, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(invocations2.length, 2);
  const resumeArgv = invocations2[1].argv;
  assert.equal(resumeArgv[0], 'exec');
  assert.equal(resumeArgv[1], 'resume');
  assert.deepEqual(resumeArgv.slice(-2), ['019cf001-aaaa-7bbb-cccc-1234567890ab', '-']);
  assert.ok(!resumeArgv.includes('-s'));
  assert.ok(!resumeArgv.includes('--sandbox'));
  assert.ok(!resumeArgv.includes('-C'));
  assert.ok(!resumeArgv.includes('--cd'));
  assert.ok(!resumeArgv.includes('--color'));
  assert.ok(resumeArgv.includes('-m'));
  assert.ok(resumeArgv.includes('gpt-5.4-mini'));
  assert.ok(resumeArgv.includes('model_reasoning_effort="low"'));
  assert.ok(parseAgentApiMessage(syncedMsgEntries2[1].args).includes('已基于已有会话恢复上下文并完成追问'));

  // Readonly & review sandbox enforcement check
  const revThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-codex-1',
    title: 'Codex Review 只读沙盒校验',
    taskPrompt: '仅检查代码风格。',
    threadType: 'review',
    createWorktree: false,
    engine: 'codex',
    sandboxMode: 'danger-full-access', // Must be forced down to read-only for review/readonly
  });
  assert.equal(revThread.codex.sandboxMode, 'read-only');
  await waitFor(() => loadRegistry().threads[revThread.threadId]?.notifiedCoordinatorAt || null, {
    label: 'review thread completion callback',
  });

  // Archive cleanly (zero LS)
  const arcRes = await archiveThread(dispatched.displayId, {
    workspacePath: repoDir,
    coordinatorId: 'coord-codex-1',
    requireScope: true,
    forceWorktree: true,
  });
  assert.equal(arcRes.archived, true);
  assert.equal(arcRes.thread.bucket, 'archived');
  assert.ok(existsSync(join(stateDir, 'codex-runs', dispatched.threadId, 'events.jsonl')));
});

test('Issue #27 Codex cancel + tombstone callback suppression + failed spawn worktree rollback', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-cancel-');
  const repoDir = join(tempRoot, 'cancel-repo');
  initGitRepo(repoDir);
  seedCoordinator(repoDir, 'coord-cancel-1');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const mockCodexBin = writeMockCodexCli(tempRoot, codexLog);

  // 1. Missing executable must roll back freshly created worktree & branch cleanly
  const badSettings = loadSettings();
  badSettings.codex.binaryPath = join(tempRoot, 'does-not-exist-codex.exe');
  saveSettings(badSettings);

  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: 'coord-cancel-1',
        title: 'Should rollback worktree',
        taskPrompt: 'Test failure cleanup',
        createWorktree: true,
        engine: 'codex',
      }),
    /Codex CLI/i,
  );
  const wtRoot = join(dirname(repoDir), '.worktrees', 'cancel-repo');
  if (existsSync(wtRoot)) {
    assert.deepEqual(readdirSync(wtRoot), []);
  }
  const branchesOut = execFileSync('git', ['branch'], { cwd: repoDir, encoding: 'utf8' });
  assert.ok(!branchesOut.includes('should-rollback-worktree'));

  // 2. Spawn sleeping Codex process and cancel it mid-turn
  const goodSettings = loadSettings();
  goodSettings.codex.binaryPath = mockCodexBin;
  saveSettings(goodSettings);

  const sleeping = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-cancel-1',
    title: 'Long running Codex sleep task',
    taskPrompt: 'Please run [SLEEP] task.',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
  });
  assert.equal(sleeping.runState, 'RUN_STATE_RUNNING');
  assert.ok(sleeping.codex.pid > 0);

  // Wait until thread.started was written by child process
  await waitFor(async () => {
    const s = await syncThreads({ workspacePath: repoDir });
    return s.threads.find((x) => x.threadId === sleeping.threadId)?.codex?.sessionId ? true : null;
  }, { label: 'sleeping codex session start' });

  const cancelRes = await cancelThread({
    threadId: sleeping.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-cancel-1',
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.canceled, true);
  assert.equal(cancelRes.thread.runState, 'RUN_STATE_IDLE');
  assert.ok(cancelRes.thread.canceledAt);

  // Must NOT send [THREAD_COMPLETION_SYNC] after cancel
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(readAgentApiLog(agentApiLog).length, 0);

  // Post-cancel follow-up clears cancel tombstone and finishes cleanly with callback
  const resumeRes = await sendThreadMessage({
    threadId: sleeping.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-cancel-1',
    requireScope: true,
    message: 'Now run normal short turn without sleep',
  });
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.thread.canceledAt, undefined);
  assert.ok(resumeRes.thread.cancelClearedAt);

  const cbEntries = await waitFor(() => {
    const entries = readAgentApiLog(agentApiLog);
    const th = loadRegistry().threads[sleeping.threadId];
    return entries.length >= 1 && th?.notifiedCoordinatorAt ? entries : null;
  }, { label: 'post-cancel resume completion callback & notifiedCoordinatorAt' });
  assert.match(parseAgentApiMessage(cbEntries[0].args), /\[THREAD_COMPLETION_SYNC\]/);
});

test('Issue #27 Watchdog detects Codex abnormal exit (codex_process_failed) and silent stall without LS', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-wd-');
  const repoDir = join(tempRoot, 'wd-repo');
  initGitRepo(repoDir);
  const key = seedCoordinator(repoDir, 'coord-wd-1');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const mockCodexBin = writeMockCodexCli(tempRoot, codexLog);

  const settings = loadSettings();
  settings.codex.binaryPath = mockCodexBin;
  saveSettings(settings);

  const failedThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-wd-1',
    title: 'Codex crash task',
    taskPrompt: 'Trigger [FAIL_EXIT_1]',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
  });

  // Wait until mock codex fails with exit 1
  await waitFor(() => {
    const th = loadRegistry().threads[failedThread.threadId];
    return th?.codex?.exitedAt ? th : null;
  }, { label: 'codex abnormal exit recorded' });

  const regAfterFail = loadRegistry();
  assert.equal(regAfterFail.threads[failedThread.threadId].runState, 'RUN_STATE_IDLE');
  assert.equal(regAfterFail.threads[failedThread.threadId].codex.abnormalExit, true);
  assert.equal(regAfterFail.threads[failedThread.threadId].codex.exitCode, 1);

  // Zero completion callbacks must have been sent for a failed run
  const earlyLog = readAgentApiLog(agentApiLog);
  assert.equal(earlyLog.length, 0, `Unexpected early agentapi send: ${JSON.stringify(earlyLog)}`);

  // Watchdog patrol immediately triggers codex_process_failed alert to Coordinator (bypassing startup grace!)
  let lsCalled = 0;
  const patrolRes = await patrolProjectScope(key, {
    manual: true,
    deps: {
      getConversation: async (convId) => {
        lsCalled++;
        // Only Coordinator status check uses getConversation; Codex worker thread must NOT touch LS
        assert.equal(convId, 'coord-wd-1');
        return { conversation: { state: { runState: 'RUN_STATE_IDLE' } } };
      },
    },
  });
  assert.equal(patrolRes.stalledCount, 1);
  assert.equal(patrolRes.alertedCount, 1);
  assert.equal(lsCalled, 1);

  const alerts = readAgentApiLog(agentApiLog);
  assert.equal(alerts.length, 1);
  const alertMsg = parseAgentApiMessage(alerts[0].args);
  assert.match(alertMsg, /\[THREAD_STALL_ALERT\]/);
  assert.match(alertMsg, /codex_process_failed/);
  assert.ok(!alertMsg.includes('conversation://codex:'));

  // Also test external dead PID healing when thread record is stale RUN_STATE_RUNNING without handleCodexTurnExit
  const deadPidTid = 'pt-dead-codex-1';
  mutateRegistry((freshReg) => {
    freshReg.threads[deadPidTid] = {
      threadId: deadPidTid,
      projectSeq: 99,
      localId: 'thr-099',
      displayId: 'thr-099',
      conversationId: `codex:${deadPidTid}`,
      coordinatorId: 'coord-wd-1',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      threadType: 'readonly',
      engine: 'codex',
      title: 'Externally died codex',
      runState: 'RUN_STATE_RUNNING',
      bucket: 'working',
      archived: false,
      codex: {
        pid: 999999999,
        turnSeq: 1,
      },
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      updatedAt: new Date(Date.now() - 120_000).toISOString(),
    };
  });

  const patrolDead = await patrolProjectScope(key, {
    manual: true,
    targetThreadId: deadPidTid,
    deps: {
      isCodexThreadProcessRunning: () => false,
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
    },
  });
  assert.equal(patrolDead.stalledCount, 1);
  const healed = loadRegistry().threads[deadPidTid];
  assert.equal(healed.runState, 'RUN_STATE_IDLE');
  assert.equal(healed.bucket, 'waiting');
  assert.equal(healed.waitingReason, 'error');
  assert.equal(healed.codex.abnormalExit, true);
});


test('P0-2: concurrent sendThreadMessage triggers single-flight lock + disk re-check and prevents double exec resume spawn', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-p02-race-');
  const repoDir = join(tempRoot, 'race-repo');
  initGitRepo(repoDir);
  seedCoordinator(repoDir, 'coord-race-1');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const mockCodexBin = writeMockCodexCli(tempRoot, codexLog);

  const settings = loadSettings();
  settings.codex.binaryPath = mockCodexBin;
  saveSettings(settings);

  const thread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-race-1',
    title: 'Single flight resume test',
    taskPrompt: 'Initial short run',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
  });

  await waitFor(() => loadRegistry().threads[thread.threadId]?.notifiedCoordinatorAt || null, {
    label: 'initial turn completion before race follow-up',
  });

  // Reset invocation count tracking before concurrent resume test
  const preCount = readFileSync(codexLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
  assert.equal(preCount, 1);

  // Fire two concurrent sendThreadMessage calls simultaneously with [SLEEP]
  const p1 = sendThreadMessage({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-race-1',
    requireScope: true,
    message: 'Concurrent follow-up 1 [SLEEP]',
  });
  const p2 = sendThreadMessage({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-race-1',
    requireScope: true,
    message: 'Concurrent follow-up 2 [SLEEP]',
  });

  const settled = await Promise.allSettled([p1, p2]);
  const fulfilled = settled.filter((r) => r.status === 'fulfilled');
  const rejected = settled.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one concurrent sendThreadMessage must win single-flight lock');
  assert.equal(rejected.length, 1, 'Second concurrent sendThreadMessage must reject fail-closed');
  assert.match(rejected[0].reason.message, /already has a follow-up turn|currently running/i);

  // Even a stale snapshot with older turnSeq & pid=0 must report running via mem tracker
  assert.equal(
    isCodexThreadProcessRunning({
      threadId: thread.threadId,
      archived: false,
      codex: { pid: 0, turnSeq: 1 },
    }),
    true,
    'isCodexThreadProcessRunning must return true whenever activeCodexChildren has !exited handle',
  );

  // Even after Call 1 completes & releases single-flight lock, Call 3 sees RUN_STATE_RUNNING / active handle
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: thread.displayId,
        workspacePath: repoDir,
        coordinatorId: 'coord-race-1',
        requireScope: true,
        message: 'Third attempt while still running',
      }),
    /currently running/i,
  );

  const postCalls = await waitFor(() => {
    const lines = readFileSync(codexLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    return lines.length >= 2 ? lines.length : null;
  }, { label: 'single exec resume invocation recorded' });
  await new Promise((r) => setTimeout(r, 120));
  const finalCalls = readFileSync(codexLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
  assert.equal(postCalls, 2);
  assert.equal(finalCalls, 2, 'Only ONE exec resume subprocess must have spawned');

  // Cancel sleeping follow-up cleanly before temp cleanup
  await cancelThread({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-race-1',
  });
  const eventsPath = getCodexEventsPath(loadRegistry({ bypassCache: true }).threads[thread.threadId]);
  await waitFor(() => {
    if (!existsSync(eventsPath)) return null;
    const raw = readFileSync(eventsPath, 'utf8');
    return raw.includes('"pt.turn_exit"') && raw.includes('"turn":2') ? true : null;
  }, { label: 'codex cancel turn 2 pt.turn_exit recorded before temp cleanup' });
  await new Promise((r) => setTimeout(r, 80));
});

test('P1-4: rebindCoordinator baselines historical idle Codex threads to prevent callback avalanche while preserving post-rebind turns', async (t) => {
  const { tempRoot, stateDir } = makeEnv(t, 'pt-codex-p14-rebind-');
  const repoDir = join(tempRoot, 'rebind-repo');
  initGitRepo(repoDir);
  seedCoordinator(repoDir, 'coord-old-1');

  // Use a fast-failing mock agentapi so turn 1 completes into historical IDLE without .claim / lastSyncedStepIndex
  const failAgentJs = join(tempRoot, 'fail-agentapi.mjs');
  writeFileSync(failAgentJs, 'process.stderr.write("coordinator offline");\nprocess.exit(1);\n', 'utf8');
  if (process.platform === 'win32') {
    const failCmd = join(tempRoot, 'fail-agentapi.cmd');
    writeFileSync(failCmd, `@echo off\r\n"${process.execPath}" "${failAgentJs}" %*\r\n`, 'utf8');
    process.env.ANTIGRAVITY_AGENTAPI_EXE = failCmd;
  } else {
    const failSh = join(tempRoot, 'fail-agentapi.sh');
    writeFileSync(failSh, `#!/bin/sh\nexec "${process.execPath}" "${failAgentJs}" "$@"\n`, 'utf8');
    chmodSync(failSh, 0o755);
    process.env.ANTIGRAVITY_AGENTAPI_EXE = failSh;
  }

  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const mockCodexBin = writeMockCodexCli(tempRoot, codexLog);

  const settings = loadSettings();
  settings.codex.binaryPath = mockCodexBin;
  saveSettings(settings);

  const dispatched = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-old-1',
    title: 'Historical idle Codex worker',
    taskPrompt: 'Complete initial turn cleanly',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
  });
  const claimsDir = join(stateDir, 'sync-claims');
  await waitFor(() => {
    const th = loadRegistry().threads[dispatched.threadId];
    const hasActiveSqlClaim = queryCompletionSyncLocksByThread(openStoreDb(), dispatched.threadId).some(
      (r) => r.state === 'active',
    );
    const hasDiskClaim =
      existsSync(claimsDir) &&
      readdirSync(claimsDir).some((n) => n.startsWith(`${dispatched.threadId}-`) && n.endsWith('.claim'));
    return th?.codex?.exitedAt && th.runState === 'RUN_STATE_IDLE' && !hasActiveSqlClaim && !hasDiskClaim ? th : null;
  }, { label: 'initial turn exited idle and released failed delivery claim' });

  // Backdate thread completion beyond STALE_IDLE_REBIND_GRACE_MS (300s > 120s)
  const oldIso = new Date(Date.now() - 300_000).toISOString();
  mutateRegistry((freshReg) => {
    const ft = freshReg.threads[dispatched.threadId];
    ft.lastCompletedAt = oldIso;
    ft.updatedAt = oldIso;
    delete ft.lastSyncedStepIndex;
    ft.notifiedCoordinatorAt = '';
  });

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  const rebindRes = await rebindCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'coord-old-1',
    newCoordinatorId: 'coord-new-2',
    migrateActiveThreads: true,
  });
  assert.equal(rebindRes.ok, true);

  const afterRebind = loadRegistry().threads[dispatched.threadId];
  assert.equal(afterRebind.coordinatorId, 'coord-new-2');
  assert.ok(
    Number.isInteger(afterRebind.reboundBaselineStepIndex) && afterRebind.reboundBaselineStepIndex >= 0,
    'Codex thread must record reboundBaselineStepIndex during rebind',
  );
  assert.ok(afterRebind.reboundBaselineAt);

  // Syncing threads under new Coordinator must NOT avalanche historical turn 1 completion
  await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'coord-new-2',
    requireScope: true,
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(
    readAgentApiLog(agentApiLog).length,
    0,
    'reboundBaselineStepIndex must suppress stale pre-rebind Codex completion callback',
  );

  // Direct syncCompletionToCoordinator for old step must also be suppressed
  const suppressedSync = await syncCompletionToCoordinator({
    threadId: dispatched.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-new-2',
  });
  assert.equal(suppressedSync.reason, 'suppressed_by_rebind_baseline');

  // Sending a NEW post-rebind turn advances stepIndex above reboundBaselineStepIndex and delivers callback cleanly!
  await sendThreadMessage({
    threadId: dispatched.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-new-2',
    requireScope: true,
    message: 'Post-rebind follow-up turn',
  });
  const deliveredEntries = await waitFor(() => {
    const entries = readAgentApiLog(agentApiLog);
    const curT = loadRegistry().threads[dispatched.threadId];
    return entries.length >= 1 && curT?.notifiedCoordinatorAt ? entries : null;
  }, { label: 'post-rebind Codex follow-up callback delivered to coord-new-2' });
  assert.equal(deliveredEntries.length, 1);
  assert.ok(deliveredEntries[0].args.includes('coord-new-2'));
});

test('Issue #30: codex.modeModels persistence, bottom runtime save isolation, section resets, and dispatch resolution precedence', async (t) => {
  const { tempRoot, codexHome } = makeEnv(t, 'pt-codex-mode-models-');
  const repoDir = join(tempRoot, 'mode-models-repo');
  initGitRepo(repoDir);
  seedCoordinator(repoDir, 'coord-mm-1');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  // Mock Codex CLI that ALSO responds to `debug models --bundled` while codexHome has NO models_cache.json
  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const binDir = join(tempRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const mockCliJs = join(binDir, 'mock-codex-mm.mjs');
  writeFileSync(
    mockCliJs,
    [
      'import { appendFileSync } from "node:fs";',
      'const argv = process.argv.slice(2);',
      'if (argv[0] === "--version") { process.stdout.write("codex-cli 0.120.0\\n"); process.exit(0); }',
      'if (argv[0] === "login" && argv[1] === "status") { process.stderr.write("Logged in\\n"); process.exit(0); }',
      'if (argv[0] === "debug" && argv[1] === "models") {',
      '  process.stdout.write(JSON.stringify({ models: [',
      '    { slug: "gpt-5.4", display_name: "GPT-5.4", visibility: "list", default_reasoning_level: "xhigh", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "xhigh" }], context_window: 1000000, auto_compact_token_limit: 900000 },',
      '    { slug: "gpt-5.3-codex", display_name: "GPT-5.3 Codex", visibility: "list", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] }',
      '  ] }));',
      '  process.exit(0);',
      '}',
      `appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ argv }) + "\\n", "utf8");`,
      'process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "sess-mm-1" }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }) + "\\n");',
      'process.exit(0);',
    ].join('\n'),
    'utf8',
  );
  let cliCmd = mockCliJs;
  if (process.platform === 'win32') {
    cliCmd = join(binDir, 'codex.cmd');
    writeFileSync(cliCmd, `@echo off\r\n"${process.execPath}" "${mockCliJs}" %*\r\n`, 'utf8');
  } else {
    chmodSync(cliCmd, 0o755);
  }

  // Remove pre-seeded models_cache.json and keep config.toml ONLY to prove dispatch triggers Tier 2 bundled catalog + Tier 3 config floor
  rmSync(join(codexHome, 'models_cache.json'), { force: true });
  resetCodexProbeCache();
  writeFileSync(
    join(codexHome, 'config.toml'),
    'model = "config-floor-model"\nmodel_reasoning_effort = "low"\n',
    'utf8',
  );

  // 1. Save top unified settings atomically (`defaults` + `codex.defaultEngines` + `codex.modeModels` + legacy `defaultModel`)
  const key = normalizeKey(repoDir);
  const saveTop = await saveSettingsWithFastResponse({
    scope: 'global',
    section: 'models',
    workspace: repoDir,
    worktreeModel: 'pro',
    readOnlyModel: 'flash',
    reviewModel: 'inherit',
    codex: {
      defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
      modeModels: {
        worktree: { model: 'gpt-5.4', reasoningEffort: 'xhigh' },
        readonly: { model: '', reasoningEffort: '' },
        review: { model: 'gpt-5.3-codex', reasoningEffort: 'high' },
      },
      defaultModel: 'legacy-fallback-model',
      defaultReasoningEffort: 'medium',
    },
  });
  assert.equal(saveTop.ok, true);
  assert.deepEqual(saveTop.settings.codex.modeModels, {
    worktree: { model: 'gpt-5.4', reasoningEffort: 'xhigh' },
    readonly: { model: '', reasoningEffort: '' },
    review: { model: 'gpt-5.3-codex', reasoningEffort: 'high' },
  });

  // 2. Save bottom Codex runtime card (binaryPath + worktreeSandboxMode ONLY) must NEVER overwrite defaultEngines or modeModels
  const saveRuntime = await saveSettingsWithFastResponse({
    scope: 'global',
    section: 'codex',
    workspace: repoDir,
    codex: {
      binaryPath: cliCmd,
      worktreeSandboxMode: 'danger-full-access',
    },
  });
  assert.equal(saveRuntime.ok, true);
  assert.equal(saveRuntime.settings.codex.binaryPath, cliCmd);
  assert.equal(saveRuntime.settings.codex.worktreeSandboxMode, 'danger-full-access');
  assert.deepEqual(saveRuntime.settings.codex.defaultEngines, {
    worktree: 'codex',
    readonly: 'codex',
    review: 'codex',
  });
  assert.deepEqual(saveRuntime.settings.codex.modeModels, {
    worktree: { model: 'gpt-5.4', reasoningEffort: 'xhigh' },
    readonly: { model: '', reasoningEffort: '' },
    review: { model: 'gpt-5.3-codex', reasoningEffort: 'high' },
  });

  // 3. Project override on worktree model without effort clears global effort cleanly
  const saveProj = await saveSettingsWithFastResponse({
    scope: 'project',
    section: 'models',
    workspace: repoDir,
    workspaceKey: key,
    codex: {
      modeModels: {
        worktree: { model: 'gpt-5.3-codex', reasoningEffort: '' },
      },
    },
  });
  assert.equal(saveProj.ok, true);
  const effProj = await getEffectiveSettings({ workspacePath: repoDir, workspaceKey: key });
  assert.deepEqual(effProj.codex.modeModels.worktree, {
    model: 'gpt-5.3-codex',
    reasoningEffort: '',
  });
  assert.deepEqual(effProj.codex.modeModels.review, {
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
  });

  // Clear project override for dispatch checks on global rules
  await saveSettingsWithFastResponse({
    scope: 'project',
    section: 'models',
    workspace: repoDir,
    workspaceKey: key,
    reset: true,
  });

  // 4. Verify dispatch precedence:
  // (a) worktree uses modeModels.worktree -> gpt-5.4 + xhigh (beating legacy defaultModel!)
  const tWt = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'WT modeModels',
    taskPrompt: 'Edit file',
    threadType: 'worktree',
    createWorktree: true,
  });
  assert.equal(tWt.codex.model, 'gpt-5.4');
  assert.equal(tWt.codex.reasoningEffort, 'xhigh');

  // (b) review uses modeModels.review -> gpt-5.3-codex + high
  const tRev = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'Review modeModels',
    taskPrompt: 'Review file',
    threadType: 'review',
    createWorktree: false,
  });
  assert.equal(tRev.codex.model, 'gpt-5.3-codex');
  assert.equal(tRev.codex.reasoningEffort, 'high');

  // (c) readonly has empty modeModels.readonly -> legacy fallback defaultModel + defaultReasoningEffort
  const tRoLegacy = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'Readonly legacy fallback',
    taskPrompt: 'Inspect',
    threadType: 'readonly',
    createWorktree: false,
  });
  assert.equal(tRoLegacy.codex.model, 'legacy-fallback-model');
  assert.equal(tRoLegacy.codex.reasoningEffort, 'medium');

  // (d) Explicit caller args override modeModels
  const tExplicit = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'Explicit override',
    taskPrompt: 'Check explicit',
    threadType: 'worktree',
    createWorktree: true,
    model: 'gpt-5.3-codex',
    reasoningEffort: 'low',
  });
  assert.equal(tExplicit.codex.model, 'gpt-5.3-codex');
  assert.equal(tExplicit.codex.reasoningEffort, 'low');

  // (e) Clear legacy defaultModel -> readonly falls back to config.toml floor AND Tier 2 bundled lookup works
  saveSettings({
    scope: 'global',
    section: 'models',
    codex: {
      defaultModel: '',
      defaultReasoningEffort: '',
    },
  });
  const tRoCfg = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'Readonly config floor',
    taskPrompt: 'Check config',
    threadType: 'readonly',
    createWorktree: false,
  });
  assert.equal(tRoCfg.codex.model, 'config-floor-model');
  assert.equal(tRoCfg.codex.reasoningEffort, 'low');

  // (f) Explicit Tier 2 bundled model without effort picks bundled model's default_reasoning_level (override config.toml only when config.toml has no effort; with config effort present keeps config effort, so remove config effort briefly)
  writeFileSync(join(codexHome, 'config.toml'), '', 'utf8');
  const tBundledEffort = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'Bundled default effort check',
    taskPrompt: 'Check bundled catalog',
    threadType: 'readonly',
    createWorktree: false,
    model: 'gpt-5.4',
  });
  assert.equal(tBundledEffort.codex.model, 'gpt-5.4');
  assert.equal(tBundledEffort.codex.reasoningEffort, 'xhigh', 'Dispatch must resolve default_reasoning_level from Tier 2 debug models --bundled when cache & config lack it');

  // 5. Reset section="codex_runtime" preserves defaultEngines & modeModels while resetting binaryPath & worktreeSandboxMode;
  //    Reset section="models" resets defaults + defaultEngines + modeModels while preserving binaryPath & worktreeSandboxMode!
  const resetRt = await saveSettingsWithFastResponse({
    scope: 'global',
    section: 'codex_runtime',
    workspace: repoDir,
    reset: true,
  });
  assert.equal(resetRt.ok, true);
  assert.equal(resetRt.settings.codex.binaryPath, '');
  assert.equal(resetRt.settings.codex.worktreeSandboxMode, 'workspace-write');
  assert.equal(resetRt.settings.codex.defaultEngines.worktree, 'codex');
  assert.deepEqual(resetRt.settings.codex.modeModels.worktree, { model: 'gpt-5.4', reasoningEffort: 'xhigh' });

  saveSettings({
    scope: 'global',
    codex: { binaryPath: cliCmd, worktreeSandboxMode: 'danger-full-access' },
  });
  const resetModels = await saveSettingsWithFastResponse({
    scope: 'global',
    section: 'models',
    workspace: repoDir,
    reset: true,
  });
  assert.equal(resetModels.ok, true);
  assert.equal(resetModels.settings.defaults.worktreeModel, 'inherit');
  assert.equal(resetModels.settings.codex.defaultEngines.worktree, 'antigravity');
  assert.deepEqual(resetModels.settings.codex.modeModels.worktree, { model: '', reasoningEffort: '' });
  assert.equal(resetModels.settings.codex.binaryPath, cliCmd, 'Resetting section="models" must preserve Codex binaryPath');
  assert.equal(resetModels.settings.codex.worktreeSandboxMode, 'danger-full-access', 'Resetting section="models" must preserve Codex sandbox policy');

  // 6. [P1-1] Legacy project override (defaultModel/defaultReasoningEffort without modeModels) overrides new global modeModels,
  //    and project section="models" reset cleanly reverts inheritance to global modeModels!
  await saveSettingsWithFastResponse({
    scope: 'global',
    section: 'models',
    workspace: repoDir,
    codex: {
      defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
      modeModels: {
        worktree: { model: 'gpt-5.4', reasoningEffort: 'xhigh' },
      },
      defaultModel: '',
      defaultReasoningEffort: '',
    },
  });
  await saveSettingsWithFastResponse({
    scope: 'project',
    section: 'codex',
    workspace: repoDir,
    workspaceKey: key,
    codex: {
      defaultModel: 'gpt-5.3-codex',
      defaultReasoningEffort: 'low',
    },
  });

  const effLegacyProj = await getEffectiveSettings({ workspacePath: repoDir, workspaceKey: key });
  assert.deepEqual(
    effLegacyProj.codex.modeModels.worktree,
    { model: 'gpt-5.3-codex', reasoningEffort: 'low' },
    'P1-1: Legacy project defaultModel/defaultReasoningEffort must override new global modeModels',
  );

  const tLegacyProjDispatch = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'P1-1 legacy project override dispatch',
    taskPrompt: 'Check legacy project override wins over global modeModels',
    threadType: 'worktree',
    createWorktree: true,
  });
  assert.equal(tLegacyProjDispatch.codex.model, 'gpt-5.3-codex');
  assert.equal(tLegacyProjDispatch.codex.reasoningEffort, 'low');

  const resetLegacyProj = await saveSettingsWithFastResponse({
    scope: 'project',
    section: 'models',
    workspace: repoDir,
    workspaceKey: key,
    reset: true,
  });
  assert.equal(resetLegacyProj.ok, true);
  assert.deepEqual(
    resetLegacyProj.effective.codex.modeModels.worktree,
    { model: 'gpt-5.4', reasoningEffort: 'xhigh' },
    'P1-1: Project models reset must restore inheritance of global modeModels',
  );

  const tAfterResetDispatch = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-mm-1',
    title: 'P1-1 post-reset inherits global modeModels',
    taskPrompt: 'Check reset inheritance',
    threadType: 'worktree',
    createWorktree: true,
  });
  assert.equal(tAfterResetDispatch.codex.model, 'gpt-5.4');
  assert.equal(tAfterResetDispatch.codex.reasoningEffort, 'xhigh');

  const allDispatchedIds = [
    tWt.threadId,
    tRev.threadId,
    tRoLegacy.threadId,
    tExplicit.threadId,
    tRoCfg.threadId,
    tBundledEffort.threadId,
    tLegacyProjDispatch.threadId,
    tAfterResetDispatch.threadId,
  ];
  await waitFor(() => {
    const regNow = loadRegistry({ bypassCache: true });
    return allDispatchedIds.every((tid) => {
      const th = regNow.threads[tid];
      return th?.codex?.exitedAt && !isCodexThreadProcessRunning(th);
    })
      ? true
      : null;
  }, { label: 'all modeModels codex child turns exited before temp cleanup', timeoutMs: 8000 });
});

test('Issue #31 G4 & non-regression: removed Worktree follow-up fails closed with worktree_removed and zero spawn while readonly succeeds', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-g4-');
  const repoDir = join(tempRoot, 'g4-repo');
  initGitRepo(repoDir);
  seedCoordinator(repoDir, 'coord-g4');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const mockCodexBin = writeMockCodexCli(tempRoot, codexLog);

  const settings = loadSettings();
  settings.codex.binaryPath = mockCodexBin;
  saveSettings(settings);

  const wtThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-g4',
    title: 'G4 isolated worktree thread',
    taskPrompt: 'Implement fix in worktree',
    createWorktree: true,
    threadType: 'worktree',
    engine: 'codex',
  });
  await waitFor(() => {
    const cur = loadRegistry().threads[wtThread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' &&
      cur.codex?.sessionId &&
      cur.codex?.exitedAt &&
      !isCodexThreadProcessRunning(cur) &&
      cur.notifiedCoordinatorAt
      ? cur
      : null;
  }, { label: 'wtThread turn 1 completed', timeoutMs: 10000 });

  const callsBeforeDelete = readAgentApiLog(codexLog).length;
  // Simulate pruned / cleaned worktree folder on disk
  execFileSync('git', ['worktree', 'remove', '--force', wtThread.worktreePath], { cwd: repoDir });
  assert.equal(existsSync(wtThread.worktreePath), false);

  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: wtThread.displayId,
        workspacePath: repoDir,
        coordinatorId: 'coord-g4',
        requireScope: true,
        message: 'Try editing deleted worktree',
      }),
    (err) => err?.code === 'worktree_removed' && /Worktree/.test(err.message),
  );
  assert.equal(
    readAgentApiLog(codexLog).length,
    callsBeforeDelete,
    'Removed worktree follow-up must fail-closed before spawning Codex in repoRoot',
  );

  // Direct adapter call even when passed workDir: repoDir must also reject fail-closed
  const adapter = createCodexEngineAdapter();
  const latestWt = loadRegistry().threads[wtThread.threadId];
  await assert.rejects(
    () =>
      adapter.sendMessage({
        thread: latestWt,
        deliveredText: 'Force write to repoDir',
        workDir: repoDir,
        settingsCodex: { binaryPath: mockCodexBin },
      }),
    (err) => err?.code === 'worktree_removed',
  );
  assert.equal(readAgentApiLog(codexLog).length, callsBeforeDelete);

  // Non-regression: readonly thread without worktreePath continues follow-up normally
  const roThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-g4',
    title: 'G4 readonly thread',
    taskPrompt: 'Inspect repo safely',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
  });
  const roTurn1 = await waitFor(() => {
    const cur = loadRegistry().threads[roThread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' &&
      cur.codex?.sessionId &&
      cur.codex?.exitedAt &&
      !isCodexThreadProcessRunning(cur) &&
      cur.notifiedCoordinatorAt
      ? cur
      : null;
  }, { label: 'readonly turn 1 completed', timeoutMs: 10000 });

  await sendThreadMessage({
    threadId: roThread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-g4',
    requireScope: true,
    message: 'Follow up readonly check',
  });
  const roEventsPath = getCodexEventsPath(loadRegistry().threads[roThread.threadId]);
  await waitFor(() => {
    const cur = loadRegistry().threads[roThread.threadId];
    if (
      cur?.runState !== 'RUN_STATE_IDLE' ||
      cur.codex?.turnSeq !== 2 ||
      !cur.codex?.exitedAt ||
      isCodexThreadProcessRunning(cur) ||
      !cur.notifiedCoordinatorAt ||
      cur.notifiedCoordinatorAt === roTurn1.notifiedCoordinatorAt
    ) {
      return null;
    }
    if (!existsSync(roEventsPath)) return null;
    const raw = readFileSync(roEventsPath, 'utf8');
    return raw.includes('"pt.turn_exit"') && raw.includes('"turn":2') ? cur : null;
  }, { label: 'readonly turn 2 completed', timeoutMs: 10000 });

  // P0-1 extra security guards:
  // (a) Empty fake directory without .git at old worktree path must be rejected
  mkdirSync(wtThread.worktreePath, { recursive: true });
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: wtThread.displayId,
        workspacePath: repoDir,
        coordinatorId: 'coord-g4',
        requireScope: true,
        message: 'Fake empty dir attempt',
      }),
    (err) => err?.code === 'worktree_removed',
  );
  removeTestTempDir(wtThread.worktreePath);

  // (b) Symlink / Win32 Junction pointing to repoRoot must be rejected fail-closed
  const junctionWt = join(tempRoot, 'junction-wt');
  let reparseCreated = false;
  try {
    symlinkSync(repoDir, junctionWt, process.platform === 'win32' ? 'junction' : 'dir');
    reparseCreated = true;
  } catch {
    reparseCreated = false;
  }
  if (reparseCreated) {
    assert.throws(
      () =>
        assertCodexWorktreeAvailableForFollowUp({
          threadType: 'worktree',
          worktreePath: junctionWt,
          repoRoot: repoDir,
        }),
      (err) => err?.code === 'worktree_removed',
    );
  }

  // (c) Path overlapping/inside repoRoot with drive/case variance must be rejected even with .git
  const nestedWt = join(repoDir, 'nested-fake-wt');
  mkdirSync(join(nestedWt, '.git'), { recursive: true });
  const caseVariedRepo =
    process.platform === 'win32' && /^[A-Za-z]:/.test(repoDir)
      ? `${repoDir[0].toLowerCase()}${repoDir.slice(1)}`
      : repoDir;
  assert.throws(
    () =>
      assertCodexWorktreeAvailableForFollowUp({
        threadType: 'worktree',
        worktreePath: nestedWt,
        repoRoot: caseVariedRepo,
      }),
    (err) => err?.code === 'worktree_removed',
  );
  assert.throws(
    () =>
      assertCodexWorktreeAvailableForFollowUp({
        threadType: 'worktree',
        worktreePath: repoDir,
        repoRoot: caseVariedRepo,
      }),
    (err) => err?.code === 'worktree_removed',
  );
  const dotDotPrefixWt = join(repoDir, '..worktree');
  mkdirSync(join(dotDotPrefixWt, '.git'), { recursive: true });
  assert.throws(
    () =>
      assertCodexWorktreeAvailableForFollowUp({
        threadType: 'worktree',
        worktreePath: dotDotPrefixWt,
        repoRoot: caseVariedRepo,
      }),
    (err) => err?.code === 'worktree_removed',
  );

  // (d) Archived Antigravity thread whose worktree was cleaned must NOT be blocked by Codex worktree guard
  const agyRemovedWt = join(tempRoot, 'agy-cleaned-wt');
  mutateRegistry((reg) => {
    reg.threads['pt-agy-arch-hist'] = {
      threadId: 'pt-agy-arch-hist',
      localId: 'thr-901',
      displayId: 'thr-901',
      projectSeq: 901,
      workspaceKey: normalizeKey(repoDir),
      workspacePath: repoDir,
      repoRoot: repoDir,
      coordinatorId: 'coord-g4',
      engine: 'antigravity',
      conversationId: 'conv-agy-arch-hist',
      threadType: 'worktree',
      worktreePath: agyRemovedWt,
      branch: 'thread/thr-901-archived',
      archived: true,
      runState: 'RUN_STATE_IDLE',
      bucket: 'archived',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });
  const agyFollowRes = await sendThreadMessage({
    threadId: 'thr-901',
    workspacePath: repoDir,
    coordinatorId: 'coord-g4',
    requireScope: true,
    message: 'Remind me what decision we made in this archived thread?',
  });
  assert.equal(agyFollowRes.ok, true);
  assert.ok(readAgentApiLog(agentApiLog).some((e) => JSON.stringify(e.args).includes('conv-agy-arch-hist')));
});

test('Issue #31 G2/G3/G5/G8: turn-1 crash without sessionId surfaces redacted stderr + waiting/error bucket, retries via exec, clears on success, and stamps ptTimestamp', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-g2358-');
  const repoDir = join(tempRoot, 'g2358-repo');
  initGitRepo(repoDir);
  seedCoordinator(repoDir, 'coord-g2358');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const codexLog = join(tempRoot, 'codex-retry-invocations.jsonl');

  const customJs = join(tempRoot, 'mock-codex-g2358.mjs');
  writeFileSync(
    customJs,
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const argv = process.argv.slice(2);
if (argv[0] === '--version') { process.stdout.write('codex-cli 0.173.0\\n'); process.exit(0); }
if (argv[0] === 'login' && argv[1] === 'status') { process.stderr.write('Logged in using ChatGPT\\n'); process.exit(0); }
let promptText = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) promptText += c;
let out = '';
for (let i = 0; i < argv.length; i++) if (argv[i] === '-o') out = argv[i + 1];
appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ argv, promptText }) + '\\n', 'utf8');

if (!promptText.includes('[RETRY_OK]')) {
  process.stderr.write('Fatal CLI crash before thread.started\\nBearer ' + ['sk', 'proj', 'crashToken99999'].join('-') + '\\n');
  process.exit(3);
}
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ type: 'thread.started', thread_id: '019cf002-retry-7bbb-cccc-1234567890ab' });
emit({ type: 'turn.started' });
await new Promise((r) => setTimeout(r, 1100));
const msg = 'Recovered cleanly via fresh codex exec.\\n\\n### 线程总结\\n- 首轮早退已重试恢复。';
emit({ type: 'item.completed', item: { id: 'msg-ok', type: 'agent_message', text: msg } });
emit({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } });
if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, msg, 'utf8'); }
`,
    'utf8',
  );
  let customBin;
  if (process.platform === 'win32') {
    customBin = join(tempRoot, 'mock-codex-g2358.cmd');
    writeFileSync(customBin, `@echo off\r\n"${process.execPath}" "${customJs}" %*\r\n`, 'utf8');
  } else {
    customBin = join(tempRoot, 'mock-codex-g2358.sh');
    writeFileSync(customBin, `#!/bin/sh\nexec "${process.execPath}" "${customJs}" "$@"\n`, 'utf8');
    chmodSync(customBin, 0o755);
  }

  const settings = loadSettings();
  settings.codex.binaryPath = customBin;
  saveSettings(settings);

  const longInitialTask =
    '## 背景\n' +
    'long memory padding '.repeat(450) +
    '\n## 任务指令\nInitial prompt fails before thread.started and must survive retry truncation.';
  const thread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-g2358',
    title: 'Turn-1 early failure + retry',
    taskPrompt: longInitialTask,
    createWorktree: true,
    threadType: 'worktree',
    engine: 'codex',
  });

  // G2 + G5: crashed turn 1 -> idle, waiting/error bucket, non-archivable, redacted stderr tail
  const crashed = await waitFor(() => {
    const cur = loadRegistry().threads[thread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' && cur.codex?.abnormalExit ? cur : null;
  }, { label: 'turn 1 early crash recorded' });

  assert.equal(crashed.codex.sessionId, '');
  assert.equal(crashed.bucket, 'waiting');
  assert.equal(crashed.waitingReason, 'error');
  assert.equal(crashed.codex.lastError.includes(['sk', 'proj', 'crashToken99999'].join('-')), false);
  assert.match(crashed.codex.lastError, /\[redacted\]/);
  assert.match(crashed.codex.lastError, /Fatal CLI crash before thread\.started/);
  assert.equal(isArchivableWorktreeThread(crashed), false);

  // Even marking read must NOT demote an errored thread into green idle (G5)
  const afterRead = await markThreadRead({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-g2358',
  });
  assert.equal(afterRead.bucket, 'waiting');
  assert.equal(afterRead.waitingReason, 'error');

  // Timeline shows redacted error item
  const tlCrashed = parseCodexThreadTimeline(crashed, [], {
    overrideEventsPath: getCodexEventsPath(crashed),
    runState: 'RUN_STATE_IDLE',
  });
  assert.ok(tlCrashed.items.some((it) => it.kind === 'error' && /Fatal CLI crash/.test(it.text)));

  // G3: Retry follow-up with model change when sessionId is empty degrades cleanly to `codex exec`
  await sendThreadMessage({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-g2358',
    requireScope: true,
    model: 'gpt-5.4-mini',
    reasoningEffort: 'high',
    message: '[RETRY_OK] Retry using gpt-5.4-mini',
  });

  const recovered = await waitFor(() => {
    const cur = loadRegistry().threads[thread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' &&
      cur.codex?.turnSeq === 2 &&
      !cur.codex?.abnormalExit &&
      cur.codex?.exitedAt &&
      !isCodexThreadProcessRunning(cur) &&
      cur.notifiedCoordinatorAt
      ? cur
      : null;
  }, { label: 'turn 2 retry recovered cleanly', timeoutMs: 10000 });

  assert.equal(recovered.codex.sessionId, '019cf002-retry-7bbb-cccc-1234567890ab');
  assert.equal(recovered.codex.abnormalExit, false);
  assert.equal(recovered.codex.lastError, '');

  const calls = readAgentApiLog(codexLog);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].argv[0], 'exec');
  assert.notEqual(calls[1].argv[1], 'resume', 'Retry without sessionId must use fresh codex exec, not resume');
  assert.ok(calls[1].argv.includes('gpt-5.4-mini'));
  assert.ok(calls[1].argv.includes('model_reasoning_effort="high"'));
  assert.match(calls[1].promptText, /## 任务指令\nInitial prompt fails before thread\.started/);

  // P1-3: syncThreads() after recovery must keep lastError empty and summary free of error prefix
  await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'coord-g2358',
    requireScope: true,
  });
  const afterSync = loadRegistry().threads[thread.threadId];
  assert.equal(afterSync.codex.lastError, '');
  assert.equal(afterSync.codex.abnormalExit, false);
  assert.equal(String(afterSync.lastSummary || '').startsWith('[Codex 异常退出]'), false);

  // G8: Relay stamped ptTimestamp on real spawned stdout events >= 1s apart
  const evFile = getCodexEventsPath(recovered);
  const rawLines = readFileSync(evFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const threadStarted2 = rawLines.find((e) => e.type === 'thread.started');
  const turnCompleted2 = rawLines.find((e) => e.type === 'turn.completed');
  assert.ok(threadStarted2?.ptTimestamp, 'Relay must stamp ptTimestamp on thread.started');
  assert.ok(turnCompleted2?.ptTimestamp, 'Relay must stamp ptTimestamp on turn.completed');
  assert.ok(Date.parse(turnCompleted2.ptTimestamp) - Date.parse(threadStarted2.ptTimestamp) >= 900);
});

test('Issue #55: non-fatal item.error converges to normal completion (auto-sync + zero watchdog false alert), while real failures & multi-turn switches behave accurately', async (t) => {
  const { tempRoot } = makeEnv(t, 'pt-codex-issue55-life-');
  const repoDir = join(tempRoot, 'issue55-repo');
  initGitRepo(repoDir);
  const key = seedCoordinator(repoDir, 'coord-issue55-1');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const codexLog = join(tempRoot, 'codex-invocations.jsonl');

  const customJs = join(tempRoot, 'mock-codex-issue55.mjs');
  writeFileSync(
    customJs,
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.172.0\\n');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  process.stderr.write('Logged in using ChatGPT\\n');
  process.exit(0);
}

let promptText = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) promptText += chunk;

let outputFile = '';
for (let i = 0; i < argv.length; i++) {
  if ((argv[i] === '-o' || argv[i] === '--output-last-message') && i + 1 < argv.length) {
    outputFile = argv[i + 1];
  }
}

appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ argv, promptText }) + '\\n', 'utf8');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'thread.started', thread_id: '019cf055-aaaa-7bbb-cccc-1234567890ab' });
emit({ type: 'turn.started' });

if (promptText.includes('[TURN_FAILED]')) {
  emit({ type: 'item.completed', item: { id: 'item_warn', type: 'error', message: 'Plugin marketplace refresh timed out after 30s' } });
  emit({ type: 'turn.failed', error: { message: 'Fatal Turn 2 model failure' } });
  process.exit(1);
}

if (promptText.includes('[CRASH_NO_TURN_COMPLETED]')) {
  emit({ type: 'item.completed', item: { id: 'item_warn_crash', type: 'error', message: 'Plugin marketplace refresh timed out after 30s' } });
  process.stderr.write('Unexpected fatal EOF before turn.completed\\n');
  process.exit(2);
}

// Non-fatal item.error followed by full agent_message + turn.completed + exit 0
emit({
  type: 'item.completed',
  item: {
    id: 'item_6',
    type: 'error',
    message: 'Failed to refresh plugin marketplace: request timed out after 30s',
  },
});
const reply = promptText.includes('[RETRY_TURN]')
  ? 'Turn 3 recovery succeeded.\\n\\n### 线程总结\\n- 重试轮含非致命警告但已正常完成。'
  : 'Task completed cleanly despite marketplace warning.\\n\\n### 线程总结\\n- 已完成代码分析与测试。';
emit({
  type: 'item.completed',
  item: { id: 'item_msg_ok', type: 'agent_message', text: reply },
});
if (outputFile) {
  mkdirSync(dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, reply, 'utf8');
}
emit({
  type: 'turn.completed',
  usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 300 },
});
process.exit(0);
`,
    'utf8',
  );

  let customBin;
  if (process.platform === 'win32') {
    customBin = join(tempRoot, 'mock-codex-issue55.cmd');
    writeFileSync(customBin, `@echo off\r\n"${process.execPath}" "${customJs}" %*\r\n`, 'utf8');
  } else {
    customBin = join(tempRoot, 'mock-codex-issue55.sh');
    writeFileSync(customBin, `#!/bin/sh\nexec "${process.execPath}" "${customJs}" "$@"\n`, 'utf8');
    chmodSync(customBin, 0o755);
  }

  const settings = loadSettings();
  settings.codex.binaryPath = customBin;
  saveSettings(settings);

  // 1. Dispatch thread that hits non-fatal item.error and finishes turn.completed + exitCode 0
  const thread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-issue55-1',
    title: 'Issue 55 non-fatal warning run',
    taskPrompt: 'Inspect codebase and report findings.',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
  });

  const finished = await waitFor(() => {
    const cur = loadRegistry().threads[thread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' &&
      cur.codex?.exitedAt &&
      !isCodexThreadProcessRunning(cur) &&
      cur.notifiedCoordinatorAt
      ? cur
      : null;
  }, { label: 'non-fatal item.error thread finished & notified coordinator', timeoutMs: 10000 });

  assert.equal(finished.codex.abnormalExit, false);
  assert.equal(finished.codex.exitCode, 0);
  assert.equal(finished.codex.lastError, '');
  assert.notEqual(finished.waitingReason, 'error');
  assert.equal(String(finished.lastSummary || '').startsWith('[Codex 异常退出]'), false);
  assert.match(finished.lastSummary, /已完成代码分析与测试/);

  const cbEntries1 = readAgentApiLog(agentApiLog);
  assert.equal(cbEntries1.length, 1);
  assert.match(parseAgentApiMessage(cbEntries1[0].args), /\[THREAD_COMPLETION_SYNC\]/);

  // Non-fatal item.error stays visible in timeline
  const msgView = await getThreadMessages({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-issue55-1',
    requireScope: true,
  });
  assert.ok(
    msgView.items.some(
      (it) => it.kind === 'error' && it.nonFatal === true && /Failed to refresh plugin marketplace/.test(it.text),
    ),
    'Timeline must keep non-fatal item.error visible for diagnostics',
  );
  assert.ok(
    msgView.items.some((it) => it.kind === 'assistant' && /已完成代码分析与测试/.test(it.text)),
  );

  // Watchdog patrol must NOT emit codex_process_failed
  const wdOk = await patrolProjectScope(key, {
    manual: true,
    deps: {
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
    },
  });
  assert.equal(wdOk.stalledCount, 0);
  assert.equal(wdOk.alertedCount, 0);
  assert.equal(readAgentApiLog(agentApiLog).length, 1);

  // 1b. Simulate stale pre-fix DB state (abnormalExit: true, waitingReason: 'error') with zero prior sync claim ->
  // both watchdog & syncThreads() (pendingAutoSyncIds) must converge cleanly and trigger [THREAD_COMPLETION_SYNC]
  const evFile1 = getCodexEventsPath(finished);
  const rawEvents1 = readFileSync(evFile1, 'utf8');
  const seedPreFixThread = (tid, localId, seq) => {
    const preRunDir = join(dirname(dirname(evFile1)), tid);
    const preEvPath = join(preRunDir, 'events.jsonl');
    mkdirSync(preRunDir, { recursive: true });
    writeFileSync(preEvPath, rawEvents1, 'utf8');
    mutateRegistry((freshReg) => {
      freshReg.threads[tid] = {
        threadId: tid,
        projectSeq: seq,
        localId,
        displayId: localId,
        conversationId: `codex:${tid}`,
        coordinatorId: 'coord-issue55-1',
        workspaceKey: key,
        workspacePath: repoDir,
        repoRoot: repoDir,
        threadType: 'readonly',
        engine: 'codex',
        title: `Stale pre-fix ${localId}`,
        runState: 'RUN_STATE_IDLE',
        bucket: 'waiting',
        waitingReason: 'error',
        archived: false,
        lastSummary: '[Codex 异常退出] Failed to refresh plugin marketplace',
        codex: {
          sessionId: finished.codex.sessionId,
          runDir: preRunDir,
          eventsFile: preEvPath,
          turnSeq: 1,
          exitedTurnSeq: 1,
          exitedAt: finished.codex.exitedAt,
          exitCode: 0,
          exitSignal: '',
          abnormalExit: true,
          lastError: 'Failed to refresh plugin marketplace',
        },
        createdAt: finished.createdAt,
        updatedAt: finished.updatedAt,
      };
    });
  };

  const staleWdTid = 'pt-issue55-stale-wd';
  seedPreFixThread(staleWdTid, 'thr-055', 55);
  const wdStaleHealed = await patrolProjectScope(key, {
    manual: true,
    targetThreadId: staleWdTid,
    deps: {
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
    },
  });
  assert.equal(wdStaleHealed.stalledCount, 0, 'Watchdog must not alert codex_process_failed when turn.completed + exitCode 0 + !hasTurnError');
  assert.equal(wdStaleHealed.alertedCount, 0);
  assert.equal(readAgentApiLog(agentApiLog).length, 1);
  const healedAfterWd = loadRegistry().threads[staleWdTid];
  assert.equal(healedAfterWd.codex.abnormalExit, false);
  assert.notEqual(healedAfterWd.waitingReason, 'error');

  // Verify syncThreads() pendingAutoSyncIds heals a pre-fix thread and auto-delivers [THREAD_COMPLETION_SYNC]
  const staleSyncTid = 'pt-issue55-stale-sync';
  seedPreFixThread(staleSyncTid, 'thr-056', 56);
  await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'coord-issue55-1',
    requireScope: true,
  });
  const afterSyncHeal = loadRegistry().threads[staleSyncTid];
  assert.equal(afterSyncHeal.codex.abnormalExit, false);
  assert.notEqual(afterSyncHeal.waitingReason, 'error');
  assert.ok(afterSyncHeal.notifiedCoordinatorAt, 'syncThreads pendingAutoSyncIds must deliver completion callback');
  assert.ok(readAgentApiLog(agentApiLog).length >= 2);
  const logMsgsAfterSync = readAgentApiLog(agentApiLog).map((entry) => parseAgentApiMessage(entry.args));
  assert.ok(
    logMsgsAfterSync.some((msg) => msg.includes('thr-056') && msg.includes('[THREAD_COMPLETION_SYNC]')),
    'pendingAutoSyncIds must send [THREAD_COMPLETION_SYNC] for healed thr-056',
  );
  // Clean up test synthetic threads from active pool before continuing to Turn 2/3 assertions
  mutateRegistry((freshReg) => {
    delete freshReg.threads[staleWdTid];
    delete freshReg.threads[staleSyncTid];
  });
  const baselineCallbackCount = readAgentApiLog(agentApiLog).length;

  // 2. Multi-turn: Turn 2 triggers genuine [TURN_FAILED] after Turn 1 succeeded -> abnormalExit === true + watchdog alert
  await sendThreadMessage({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-issue55-1',
    requireScope: true,
    message: 'Run turn 2 [TURN_FAILED]',
  });
  const turn2Failed = await waitFor(() => {
    const cur = loadRegistry().threads[thread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' &&
      cur.codex?.turnSeq === 2 &&
      cur.codex?.exitedTurnSeq === 2 &&
      !isCodexThreadProcessRunning(cur) &&
      cur.codex?.abnormalExit === true
      ? cur
      : null;
  }, { label: 'turn 2 genuine turn.failed recorded', timeoutMs: 10000 });
  assert.equal(turn2Failed.waitingReason, 'error');
  assert.match(turn2Failed.codex.lastError, /Fatal Turn 2 model failure/);
  assert.equal(readAgentApiLog(agentApiLog).length, baselineCallbackCount, 'Failed turn 2 must NOT send completion callback');

  const wdFail = await patrolProjectScope(key, {
    manual: true,
    deps: {
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
    },
  });
  assert.equal(wdFail.stalledCount, 1);
  assert.equal(wdFail.alertedCount, 1);
  const alertsAfterT2 = readAgentApiLog(agentApiLog);
  assert.equal(alertsAfterT2.length, baselineCallbackCount + 1);
  assert.match(parseAgentApiMessage(alertsAfterT2[baselineCallbackCount].args), /codex_process_failed/);

  // 3. Multi-turn recovery: Turn 3 retries with non-fatal item.error + turn.completed -> recovers cleanly
  await sendThreadMessage({
    threadId: thread.displayId,
    workspacePath: repoDir,
    coordinatorId: 'coord-issue55-1',
    requireScope: true,
    message: 'Retry turn 3 [RETRY_TURN]',
  });
  const turn3Recovered = await waitFor(() => {
    const cur = loadRegistry().threads[thread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' &&
      cur.codex?.turnSeq === 3 &&
      cur.codex?.exitedTurnSeq === 3 &&
      !cur.codex?.abnormalExit &&
      !isCodexThreadProcessRunning(cur) &&
      Number(cur.lastSyncedStepIndex) > Number(turn2Failed.lastSyncedStepIndex || 0)
      ? cur
      : null;
  }, { label: 'turn 3 recovery with non-fatal warning converged cleanly', timeoutMs: 10000 });
  assert.equal(turn3Recovered.codex.abnormalExit, false);
  assert.equal(turn3Recovered.codex.lastError, '');
  assert.notEqual(turn3Recovered.waitingReason, 'error');
  assert.match(turn3Recovered.lastSummary, /重试轮含非致命警告但已正常完成/);
  assert.equal(readAgentApiLog(agentApiLog).length, baselineCallbackCount + 2);
  assert.match(parseAgentApiMessage(readAgentApiLog(agentApiLog)[baselineCallbackCount + 1].args), /\[THREAD_COMPLETION_SYNC\]/);

  const wdRecovered = await patrolProjectScope(key, {
    manual: true,
    deps: {
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
    },
  });
  assert.equal(wdRecovered.stalledCount, 0);
  assert.equal(wdRecovered.alertedCount, 0);

  // 4. Genuine crash without turn.completed after non-fatal item.error -> abnormalExit === true + watchdog alert
  const crashThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-issue55-1',
    title: 'Issue 55 missing turn.completed crash',
    taskPrompt: 'Trigger [CRASH_NO_TURN_COMPLETED]',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
  });
  const crashed = await waitFor(() => {
    const cur = loadRegistry().threads[crashThread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' &&
      cur.codex?.exitedAt &&
      !isCodexThreadProcessRunning(cur)
      ? cur
      : null;
  }, { label: 'crash without turn.completed recorded', timeoutMs: 10000 });
  assert.equal(crashed.codex.abnormalExit, true);
  assert.equal(crashed.waitingReason, 'error');
  assert.equal(readAgentApiLog(agentApiLog).length, baselineCallbackCount + 2, 'Crash without turn.completed must NOT send completion sync');

  const wdCrash = await patrolProjectScope(key, {
    manual: true,
    deps: {
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
    },
  });
  assert.equal(wdCrash.stalledCount, 1);
  assert.equal(wdCrash.alertedCount, 1);
  assert.match(parseAgentApiMessage(readAgentApiLog(agentApiLog)[baselineCallbackCount + 2].args), /codex_process_failed/);
});

test('Issue #55 Review thr-426 [P1-2][P2-1][P2-2]: codex-engine syncStatus avoids Turn-1 lastCompletedAt on Turn-2 crash, backfills exitCode=0 on self-heal, and fails closed on turn.completed + SIGKILL', async (t) => {
  const { tempRoot, stateDir } = makeEnv(t, 'pt-codex-rev426-');
  const repoDir = join(tempRoot, 'rev426-repo');
  initGitRepo(repoDir);
  const key = seedCoordinator(repoDir, 'coord-rev426-1');

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);
  const adapter = createCodexEngineAdapter({ isPidAlive: () => false });

  // 1. [P1-2] Multi-turn crash in codex-engine syncStatus must NOT use Turn-1 lastCompletedAt for exitedAt or synthetic pt.turn_exit.endedAt
  const t1DoneIso = '2026-01-01T01:00:00.000Z';
  const crashTid = 'pt-rev426-t2crash';
  const crashRunDir = join(stateDir, 'codex-runs', crashTid);
  const crashEvPath = join(crashRunDir, 'events.jsonl');
  mkdirSync(crashRunDir, { recursive: true });
  writeFileSync(
    crashEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1 ok', createdAt: '2026-01-01T00:59:00.000Z' }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: t1DoneIso }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: t1DoneIso }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2 crash', createdAt: '2026-01-02T00:00:00.000Z' }),
      JSON.stringify({ type: 'turn.started', ptTimestamp: '2026-01-02T00:00:01.000Z' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm2_pre', type: 'agent_message', text: 'Intermediate message before crash' } }),
    ].join('\n') + '\n',
    'utf8',
  );
  const crashThread = {
    threadId: crashTid,
    runState: 'RUN_STATE_RUNNING',
    lastCompletedAt: t1DoneIso,
    lastSummary: 'Turn 1 summary',
    codex: {
      runDir: crashRunDir,
      eventsFile: crashEvPath,
      turnSeq: 2,
      pid: 999999998,
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
      abnormalExit: false,
      lastError: '',
    },
  };
  const beforeSyncMs = Date.now() - 2000;
  const syncCrashOut = adapter.syncStatus(crashThread);
  assert.equal(syncCrashOut.dirty, true);
  assert.equal(crashThread.runState, 'RUN_STATE_IDLE');
  assert.equal(crashThread.codex.abnormalExit, true);
  assert.notEqual(crashThread.codex.exitedAt, t1DoneIso);
  assert.ok(Date.parse(crashThread.codex.exitedAt) >= beforeSyncMs, 'exitedAt must reflect current detection time, not Turn-1 lastCompletedAt');
  const syntheticExit = readFileSync(crashEvPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l))
    .find((e) => e.type === 'pt.turn_exit' && Number(e.turn) === 2);
  assert.ok(syntheticExit, 'syncStatus must record synthetic pt.turn_exit for crashed Turn 2');
  assert.equal(syntheticExit.abnormal, true);
  assert.notEqual(syntheticExit.endedAt, t1DoneIso);
  assert.ok(Date.parse(syntheticExit.endedAt) >= beforeSyncMs);

  // 2. [P2-2] Historical IDLE self-heal backfills exitCode: 0 when missing on thread record
  const healTid = 'pt-rev426-heal-exitcode';
  const healRunDir = join(stateDir, 'codex-runs', healTid);
  const healEvPath = join(healRunDir, 'events.jsonl');
  mkdirSync(healRunDir, { recursive: true });
  writeFileSync(
    healEvPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Run with warning', createdAt: '2026-01-02T01:00:00.000Z' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'w_h', type: 'error', message: 'Plugin timeout' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm_h', type: 'agent_message', text: 'Done ok' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-01-02T01:00:10.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: '2026-01-02T01:00:11.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const healThread = {
    threadId: healTid,
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    waitingReason: 'error',
    lastSummary: '[Codex 异常退出] Plugin timeout',
    codex: {
      runDir: healRunDir,
      eventsFile: healEvPath,
      turnSeq: 1,
      exitedAt: '',
      exitCode: null,
      exitSignal: '',
      abnormalExit: true,
      lastError: 'Plugin timeout',
    },
  };
  const healOut = adapter.syncStatus(healThread);
  assert.equal(healOut.dirty, true);
  assert.equal(healThread.codex.abnormalExit, false);
  assert.equal(healThread.codex.exitCode, 0);
  assert.equal(healThread.codex.lastError, '');
  assert.equal(healThread.waitingReason, '');
  assert.equal(healThread.codex.exitedAt, '2026-01-02T01:00:10.000Z');

  // 3. [P2-1] Unified failure handling when turn.completed + fatal SIGKILL occur in handleCodexTurnExit & syncStatus
  const fakeCodexBin = join(tempRoot, 'fake-codex-sig.cmd');
  writeFileSync(fakeCodexBin, '@echo off\r\nexit /b 0\r\n', 'utf8');
  const sigKilledThread = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'coord-rev426-1',
    title: 'Signal after turn.completed',
    taskPrompt: 'Trigger SIGKILL after turn.completed',
    createWorktree: false,
    threadType: 'readonly',
    engine: 'codex',
    codexDeps: {
      resolveCodexExecutable: () => ({
        found: true,
        binaryPath: fakeCodexBin,
        spawnTarget: { command: fakeCodexBin, argsPrefix: [], sourcePath: fakeCodexBin },
      }),
      spawnCodexTurn: ({ eventsFilePath, onExit }) => {
        appendFileSync(
          eventsFilePath,
          [
            JSON.stringify({ type: 'thread.started', thread_id: '019cf055-sig-3333' }),
            JSON.stringify({ type: 'turn.started' }),
            JSON.stringify({ type: 'item.completed', item: { id: 'm_sig', type: 'agent_message', text: 'Message before SIGKILL' } }),
            JSON.stringify({ type: 'turn.completed', ptTimestamp: new Date().toISOString() }),
          ].join('\n') + '\n',
          'utf8',
        );
        setTimeout(() => onExit({ code: null, signal: 'SIGKILL' }), 20);
        return { pid: 999999997, pidStartedAt: Date.now(), spawnCommand: fakeCodexBin };
      },
    },
  });

  const sigFailed = await waitFor(() => {
    const cur = loadRegistry().threads[sigKilledThread.threadId];
    return cur?.runState === 'RUN_STATE_IDLE' && cur.codex?.exitedAt ? cur : null;
  }, { label: 'turn.completed + SIGKILL recorded as abnormalExit', timeoutMs: 8000 });
  assert.equal(sigFailed.codex.abnormalExit, true);
  assert.equal(sigFailed.codex.exitSignal, 'SIGKILL');
  assert.equal(sigFailed.waitingReason, 'error');
  assert.equal(readAgentApiLog(agentApiLog).length, 0, 'turn.completed + SIGKILL must NOT send completion callback');

  // Verify codex-engine syncStatus and Watchdog agree on turn.completed + SIGKILL
  const sigSyncCopy = JSON.parse(JSON.stringify(sigFailed));
  sigSyncCopy.codex.abnormalExit = false;
  sigSyncCopy.runState = 'RUN_STATE_RUNNING';
  adapter.syncStatus(sigSyncCopy);
  assert.equal(sigSyncCopy.codex.abnormalExit, true);

  const wdSig = await patrolProjectScope(key, {
    manual: true,
    targetThreadId: sigKilledThread.threadId,
    deps: {
      isCodexThreadProcessRunning: () => false,
      getConversation: async () => ({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
    },
  });
  assert.equal(wdSig.stalledCount, 1);
  assert.equal(wdSig.alertedCount, 1);
  assert.match(parseAgentApiMessage(readAgentApiLog(agentApiLog)[0].args), /codex_process_failed/);
});
