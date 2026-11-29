import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { resetCodexProbeCache } from '../lib/engines/codex-client.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  cancelThread,
  dispatchThread,
  getThreadMessages,
  loadRegistry,
  loadSettings,
  mutateRegistry,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
  updateProjectMemory,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';
import { patrolProjectScope } from '../lib/watchdog.mjs';

function makeEnv(t, prefix = 'pt-codex-life-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'project-threads');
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
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock
    }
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
  assert.equal(msgRes.thread.usage.inputTokens, 1500); // input_tokens includes cached_input_tokens
  assert.equal(msgRes.thread.usage.cacheReadTokens, 300);
  assert.equal(msgRes.thread.usage.outputTokens, 420);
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
  assert.equal(healed.bucket, 'idle');
  assert.equal(healed.codex.abnormalExit, true);
});
