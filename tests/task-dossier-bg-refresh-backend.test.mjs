import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  claimInFlightLockInDb,
  closeStoreDb,
  countArchivedThreadsByScope,
  getDbPerfStats,
  openStoreDb,
  queryArchivedDigestRowsByScope,
  queryArchivedThreadsPage,
  queryScopeArchivedFingerprintInDb,
  queryTasksByScope,
  queryThreadById,
  releaseInFlightLockInDb,
  resetDbPerfStats,
  updateTaskLastDossierRefreshInDb,
  updateThreadFieldsOptimistic,
} from '../lib/db.mjs';
import {
  extractCodexThreadCompletion,
  reduceCodexEvents,
} from '../lib/engines/codex-events.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  buildBoardDecisions,
  buildCachedStateSnapshot,
  dispatchThread,
  executeTaskDossierAction,
  finalizeTaskDossierRefreshThread,
  getTaskDossierForScope,
  initCoordinator,
  loadRegistry,
  loadSettings,
  manageTasks,
  manageTaskTodos,
  maybeScheduleAutoDossierRefresh,
  mutateRegistry,
  probeTaskDossierRefreshThread,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveSettings,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import {
  buildDossierRefreshPrompt,
  computeDossierContentSha256,
  createTaskService,
  DOSSIER_AUTO_REFRESH_DEFAULTS,
  DOSSIER_BEGIN_MARKER,
  DOSSIER_END_MARKER,
  extractDossierBlockFromText,
  hasBalancedMarkdownFences,
  isTaskDossierRefreshThread,
  MAX_DOSSIER_REFRESH_PROMPT_BYTES,
  normalizeKey,
  parseDossierRoadmapSummary,
  TASK_DOSSIER_MAX_BYTES,
  THREAD_PURPOSE_TASK_DOSSIER_REFRESH,
  truncateUtf8ToBytes,
  updateTaskDossierSection,
} from '../lib/tasks.mjs';
import {
  stepFenceState,
} from '../lib/task-todos.mjs';
import { buildCoordinatorReport, extractLatestRawAssistantText } from '../lib/transcript.mjs';
import {
  buildWatchdogBoardSummary,
  evaluateThreadWatchdogState,
  patrolProjectScope,
} from '../lib/watchdog.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const requireFromHere = createRequire(import.meta.url);
const { DatabaseSync } = requireFromHere('node:sqlite');

function createTempEnv(t, prefix = 'pt-dossier-bg-backend-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'APT_PLUGIN_ROOT',
    'PROJECT_THREADS_PLUGIN_ROOT',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.APT_PLUGIN_ROOT;
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  resetModelConfigCache();
  resetRepoInfoCache();
  resetStorePerfCaches();

  t.after(() => {
    closeStoreDb(stateDir);
    resetModelConfigCache();
    resetRepoInfoCache();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Bg Refresh Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeMockAgentApi(tempRoot, sentLogPath) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(sentLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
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
  chmodSync(shFile, 0o755);
  return shFile;
}

function writeMockCodexCli(tempRoot, { invocationLog, dossierPayload = '', mode = 'ok' } = {}) {
  const jsFile = join(tempRoot, `mock-codex-${mode}.mjs`);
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
  JSON.stringify({ argv, stdinBytes: Buffer.byteLength(promptText, 'utf8'), mode: ${JSON.stringify(mode)} }) + '\\n',
  'utf8',
);

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'thread.started', thread_id: '019cf999-aaaa-7bbb-cccc-1234567890ab' });
emit({ type: 'turn.started' });

if (${JSON.stringify(mode)} === 'sleep') {
  emit({
    type: 'item.started',
    item: { id: 'item_sleep', type: 'command_execution', command: 'read-only scan', status: 'in_progress' },
  });
  setTimeout(() => process.exit(0), 20000);
} else if (${JSON.stringify(mode)} === 'crash') {
  emit({ type: 'turn.failed', error: { message: 'Simulated Codex crash' } });
  process.exit(2);
} else if (${JSON.stringify(mode)} === 'bad_output') {
  const msg = 'No markers present in output.';
  if (outputFile) {
    mkdirSync(dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, msg, 'utf8');
  }
  emit({ type: 'item.completed', item: { id: 'item_msg', type: 'agent_message', text: msg } });
  emit({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } });
  process.exit(0);
} else {
  const msg = ${JSON.stringify(dossierPayload)};
  if (outputFile) {
    mkdirSync(dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, msg, 'utf8');
  }
  emit({ type: 'item.completed', item: { id: 'item_msg', type: 'agent_message', text: msg } });
  emit({ type: 'turn.completed', usage: { input_tokens: 200, output_tokens: 800 } });
  process.exit(0);
}
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, `mock-codex-${mode}.cmd`);
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, `mock-codex-${mode}.sh`);
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  chmodSync(shFile, 0o755);
  return shFile;
}

function startMockLs(t) {
  let seq = 0;
  const conversations = {};
  const cancelCalls = [];
  const createCalls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = String(req.url || '').split('?')[0];
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (path.endsWith('/CreateConversation')) {
        seq += 1;
        const cid = `conv-bg-${seq}`;
        conversations[cid] = {
          id: cid,
          state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() },
          annotations: {},
        };
        createCalls.push({ cid, body });
        res.end(JSON.stringify({ conversation: conversations[cid] }));
        return;
      }
      if (path.endsWith('/SendUserCascadeMessage')) {
        const cid = String(body.conversationId || '');
        if (conversations[cid]) {
          conversations[cid].state.runState = 'RUN_STATE_RUNNING';
        }
        res.end(JSON.stringify({}));
        return;
      }
      if (path.endsWith('/GetConversation')) {
        const cid = String(body.conversationId || body.id || '');
        const conv = conversations[cid] || null;
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (path.endsWith('/CancelCascadeInvocation')) {
        const cid = String(body.cascadeId || body.conversationId || '');
        cancelCalls.push(cid);
        if (conversations[cid]) {
          conversations[cid].state.runState = 'RUN_STATE_IDLE';
        }
        res.end(JSON.stringify({ canceled: true }));
        return;
      }
      if (path.endsWith('/UpdateConversation')) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (path.endsWith('/GetSelectableModels') || path.endsWith('/GetModelConfig')) {
        res.end(JSON.stringify({ models: [], defaultModel: null }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // ignore
        }
      });
      resolveFn({
        address: `127.0.0.1:${addr.port}`,
        conversations,
        cancelCalls,
        createCalls,
      });
    });
  });
}

function writeTranscriptLogs(appDataDir, convId, compactSteps, fullSteps = compactSteps) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    compactSteps.map((s) => JSON.stringify(s)).join('\n') + '\n',
    'utf8',
  );
  writeFileSync(
    join(logsDir, 'transcript_full.jsonl'),
    fullSteps.map((s) => JSON.stringify(s)).join('\n') + '\n',
    'utf8',
  );
  return join(logsDir, 'transcript.jsonl');
}

function callMcpBatch(env, messages, extraEnv = {}) {
  return new Promise((resolveFn, rejectFn) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'mcp', 'server.mjs')], {
      env: buildTestChildEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
          ...extraEnv,
        },
        { tempRoot: env.tempRoot },
      ),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', rejectFn);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectFn(new Error(`MCP exited with ${code}: ${stderr}`));
        return;
      }
      const parsed = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolveFn(parsed);
    });
    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

const queryInFlightLock = (db, lockKind, lockKey) =>
  db.prepare('SELECT * FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?').get(lockKind, lockKey) || null;

function runNodeScript(args, { input = '', env = {}, cwd = REPO_ROOT } = {}) {
  return new Promise((resolveFn) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('close', (code) => resolveFn({ code, stdout, stderr }));
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

test('extractDossierBlockFromText handles CRLF, fenced examples, multiple blocks, outer fence unwrap, and strict validation', () => {
  assert.equal(computeDossierContentSha256('a\r\nb\r'), computeDossierContentSha256('a\nb\n'));

  const sampleBody = '# [tsk-001] Demo\n\n## 背景与目标\n正文更新。\n\n## 当前待办与路线图\n- [x] 步骤 A\n- [ ] 步骤 B';
  const tricky = [
    '先展示错误示例（应忽略）：',
    '```markdown',
    DOSSIER_BEGIN_MARKER,
    '# [fake] Do Not Pick Example',
    DOSSIER_END_MARKER,
    '```',
    '',
    '第一版草稿：',
    `${DOSSIER_BEGIN_MARKER}\r\n# [tsk-001] Draft 1\r\nFirst\r\n${DOSSIER_END_MARKER}`,
    '',
    '最终版：',
    `${DOSSIER_BEGIN_MARKER}\r\n${sampleBody.replace(/\n/g, '\r\n')}\r\n${DOSSIER_END_MARKER}`,
  ].join('\n');

  const extracted = extractDossierBlockFromText(tricky);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.content, `${sampleBody}\n`);
  assert.equal(extracted.sha256, computeDossierContentSha256(`${sampleBody}\n`));
  assert.equal(extracted.content.includes('\r'), false);

  const outerWrapped = `\`\`\`markdown\n${DOSSIER_BEGIN_MARKER}\n# Wrapped\n- [x] ok\n${DOSSIER_END_MARKER}\n\`\`\``;
  const unwrapped = extractDossierBlockFromText(outerWrapped);
  assert.equal(unwrapped.ok, true);
  assert.match(unwrapped.content, /^# Wrapped/m);

  const doubleWrapped = `\`\`\`markdown\n\`\`\`markdown\n${DOSSIER_BEGIN_MARKER}\n# Double\n${DOSSIER_END_MARKER}\n\`\`\`\n\`\`\``;
  assert.equal(extractDossierBlockFromText(doubleWrapped).ok, false);
  assert.equal(extractDossierBlockFromText('```\nplain\n```').errorCode, 'dossier_markers_missing');
  assert.equal(extractDossierBlockFromText(`${DOSSIER_END_MARKER}\n# Rev\n${DOSSIER_BEGIN_MARKER}`).errorCode, 'dossier_markers_missing');
  assert.equal(extractDossierBlockFromText(`${DOSSIER_BEGIN_MARKER}\n   \n${DOSSIER_END_MARKER}`).errorCode, 'dossier_empty');
  assert.equal(extractDossierBlockFromText(`${DOSSIER_BEGIN_MARKER}\nno heading\n${DOSSIER_END_MARKER}`).errorCode, 'invalid_dossier_markdown');
  assert.equal(extractDossierBlockFromText(`${DOSSIER_BEGIN_MARKER}\n# Has\0Nul\n${DOSSIER_END_MARKER}`).errorCode, 'invalid_dossier_output');

  const huge = `${DOSSIER_BEGIN_MARKER}\n# Huge\n${'x'.repeat(TASK_DOSSIER_MAX_BYTES + 64)}\n${DOSSIER_END_MARKER}`;
  assert.equal(extractDossierBlockFromText(huge).errorCode, 'dossier_too_large');

  // [P2-1] parseDossierRoadmapSummary strips U+00B7 middle dots from nextTodo
  const roadmapWithMidDot = parseDossierRoadmapSummary(
    '# [tsk-001] Demo\n\n## 当前待办与路线图\n- [ ] 检查 \u00b7 模块A \u00b7 回归项\n- [x] 已完成\n',
  );
  assert.ok(roadmapWithMidDot);
  assert.equal(roadmapWithMidDot.nextTodo.includes('\u00b7'), false);
  assert.equal(roadmapWithMidDot.nextTodo, '检查 - 模块A - 回归项');
});

test('dual-engine raw last-turn extraction preserves >4200 char untruncated output while leaving 4200-char summary reports intact', (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-bg-raw-extract-');
  const longTextBody = `# [tsk-001] Long Dossier\n\n## 解决方案\n${'详细的架构说明与实现验证记录。'.repeat(380)}\n\n## 当前待办与路线图\n- [x] 已完成\n`;
  const wrappedOutput = `${DOSSIER_BEGIN_MARKER}\n${longTextBody}${DOSSIER_END_MARKER}`;
  assert.ok(wrappedOutput.length > 5200);

  // 1. Antigravity: compact transcript truncated + full transcript preserved
  const convId = 'conv-raw-long-001';
  const compactSteps = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: 'prompt' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-02T01:00:05Z',
      content: 'Scanning files...',
      tool_calls: [{ name: 'read_file' }],
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-02T01:00:20Z',
      content: wrappedOutput.slice(0, 800),
      tool_calls: [],
      truncated_fields: ['content'],
    },
  ];
  const fullSteps = [
    compactSteps[0],
    compactSteps[1],
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-02T01:00:20Z',
      content: wrappedOutput,
      tool_calls: [],
    },
  ];
  const transcriptPath = writeTranscriptLogs(appDataDir, convId, compactSteps, fullSteps);
  const rawAgy = extractLatestRawAssistantText(convId, transcriptPath);
  assert.equal(rawAgy.waitingOnBackgroundTask, false);
  assert.equal(rawAgy.rawText, wrappedOutput);
  assert.ok(rawAgy.rawText.length > 5200);

  // Legacy buildCoordinatorReport stays bounded around ~4200 chars
  const cappedReport = buildCoordinatorReport(longTextBody);
  assert.ok(cappedReport.length <= 4250);

  // Respects intermediate tool_calls vs final non-tool-call PLANNER_RESPONSE
  const onlyToolsTranscript = writeTranscriptLogs(appDataDir, 'conv-only-tools', [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-02T01:00:05Z',
      content: 'Should not pick tool turn',
      tool_calls: [{ name: 'read_file' }],
    },
  ]);
  assert.equal(extractLatestRawAssistantText('conv-only-tools', onlyToolsTranscript).rawText, '');

  // Codex last-message.md fallback when stdout events lack text
  const codexNoMsgEvents = join(tempRoot, 'codex-events-nomsg.jsonl');
  writeFileSync(
    codexNoMsgEvents,
    [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-sess-fb' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 50 } }),
    ].join('\n') + '\n',
    'utf8',
  );
  const codexFbLastMsg = join(tempRoot, 'turn-001.last-message.md');
  writeFileSync(codexFbLastMsg, wrappedOutput, 'utf8');
  const compFallback = extractCodexThreadCompletion(
    {
      threadId: 'pt-codex-fb',
    },
    { overrideEventsPath: codexNoMsgEvents },
  );
  assert.equal(compFallback.rawText, wrappedOutput);
  assert.ok(compFallback.fullReport.length <= 4205);

  // 2. Codex: reduceCodexEvents + last-message fallback preserve full rawText while fullReport stays capped
  const codexEventsPath = join(tempRoot, 'codex-events.jsonl');
  const lastMsgPath = join(tempRoot, 'turn-001.last-message.md');
  writeFileSync(lastMsgPath, wrappedOutput, 'utf8');
  const codexEvents = [
    { type: 'thread.started', thread_id: 'codex-sess-1' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: wrappedOutput } },
    { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 900 } },
  ];
  writeFileSync(codexEventsPath, codexEvents.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  const reduced = reduceCodexEvents(codexEvents);
  assert.equal(reduced.rawText, wrappedOutput);
  assert.ok(reduced.fullReport.length <= 4205);

  const comp = extractCodexThreadCompletion({
    threadId: 'pt-codex-raw',
    codex: { runDir: tempRoot, eventsFile: codexEventsPath },
  });
  assert.equal(comp.rawText, wrappedOutput);
  assert.ok(comp.fullReport.length <= 4205);
});

test('Antigravity full bg refresh cycle, 6 silent intercepts, Stop/PreInvocation/Watchdog/BoardDecisions isolation, and hiding', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir } = createTempEnv(t, 'pt-bg-agy-cycle-');
  const repoDir = join(tempRoot, 'repo-agy');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi-sent.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-bg-agy-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordConvId = 'conv-coord-agy-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConvId, title: '主控会话' });

  // Normal linked worker thread
  const workerRes = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    title: '普通子线程',
    taskPrompt: 'Inspect baseline',
    threadType: 'readonly',
    createWorktree: false,
  });
  const workerConvId = workerRes.conversationId;
  ls.conversations[workerConvId].state.runState = 'RUN_STATE_IDLE';

  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    title: '实现后台汇总方案',
    threadIds: [workerRes.threadId],
  });
  const taskId = taskRes.task.localId;

  // Initialize dossier with baseline content
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });

  // Launch concurrent refresh_background calls -> Phase 1 atomic dedup ensures only 1 side thread
  const [r1, r2] = await Promise.all([
    executeTaskDossierAction({
      action: 'refresh_background',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
      engine: 'antigravity',
      message: 'Focus on module A',
    }),
    executeTaskDossierAction({
      action: 'refresh_background',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
      engine: 'antigravity',
      message: 'Focus on module A',
    }),
  ]);
  const winners = [r1, r2].filter((r) => !r.deduplicated);
  const losers = [r1, r2].filter((r) => r.deduplicated);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);

  const sideThreadId = winners[0].backgroundRefresh.threadId;
  const sideConvId = winners[0].backgroundRefresh.conversationId;
  assert.equal(losers[0].backgroundRefresh.status, 'running');
  assert.notEqual(losers[0].backgroundRefresh.localId, taskId, 'Phase 1 dedup must never put tsk-NNN in localId');
  if (losers[0].backgroundRefresh.threadId) {
    assert.equal(losers[0].backgroundRefresh.threadId, sideThreadId);
  } else {
    assert.equal(losers[0].backgroundRefresh.localId, '');
  }
  assert.equal(ls.createCalls.length, 2, 'Phase 1 lock must prevent duplicate LS CreateConversation');
  assert.equal(winners[0].backgroundRefresh.status, 'running');
  assert.equal(winners[0].refresh.threadId, sideThreadId);

  const db = openStoreDb();
  const sideRow = queryThreadById(db, sideThreadId, { includeTaskPrompt: true });
  assert.equal(sideRow.purpose, THREAD_PURPOSE_TASK_DOSSIER_REFRESH);
  assert.equal(isTaskDossierRefreshThread(sideRow), true);
  assert.equal(Boolean(sideRow.taskId), false, 'must not link into task_thread_links');
  assert.ok(queryInFlightLock(db, 'task_dossier_refresh', winners[0].task.taskKey));

  // Subsequent single call deduplicates as well
  const r3 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(r3.deduplicated, true);
  assert.equal(r3.backgroundRefresh.threadId, sideThreadId);

  // Simulate active tool progress and verify Watchdog + BoardDecisions ignore side thread completely
  writeTranscriptLogs(appDataDir, sideConvId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T00:00:00Z', content: 'prompt' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T00:00:02Z',
      tool_calls: [{ name: 'read_file' }],
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T00:00:05Z',
      tool_calls: [{ name: 'grep_search' }],
    },
  ]);

  // Age updatedAt to look stalled to watchdog if not skipped
  mutateRegistry((reg) => {
    reg.threads[sideThreadId].updatedAt = '2026-01-01T00:00:00Z';
    reg.threads[sideThreadId].createdAt = '2026-01-01T00:00:00Z';
  });

  const regNow = loadRegistry();
  const wdEval = evaluateThreadWatchdogState({
    thread: regNow.threads[sideThreadId],
    signals: { runState: 'RUN_STATE_RUNNING' },
    nowMs: Date.now(),
  });
  assert.equal(wdEval.stalled, false);
  assert.equal(wdEval.skipReason, 'internal_dossier_refresh');
  const wdPatrol = await patrolProjectScope(r1.scopeKey, { manual: true });
  assert.equal(wdPatrol.alertedCount, 0);
  assert.equal(wdPatrol.stalledCount, 0);
  const wdSummary = buildWatchdogBoardSummary(regNow, loadSettings(), r1.scopeKey, repoDir);
  assert.equal(wdSummary.stalledCount, 0);

  const snapshot = await buildCachedStateSnapshot({ scopeKey: r1.scopeKey, compact: true });
  assert.equal(snapshot.threads.some((tItem) => tItem.threadId === sideThreadId), false);
  assert.equal(snapshot.archivedCount, 0);

  const decisions = buildBoardDecisions(regNow, r1.scopeKey);
  assert.equal(decisions.some((d) => String(d.threadId || '') === sideThreadId), false);

  // Sync should also hide it
  const synced = await syncThreads(r1.scopeKey);
  assert.equal(synced.threads.some((tItem) => tItem.threadId === sideThreadId), false);

  // MCP list_threads hides internal by default and includes with includeInternal: true
  const mcpMsgs = await callMcpBatch(
    { tempRoot, geminiDir, appDataDir },
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_threads',
          arguments: { workspacePath: repoDir, coordinatorId: coordConvId },
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'list_threads',
          arguments: { workspacePath: repoDir, coordinatorId: coordConvId, includeInternal: true },
        },
      },
    ],
  );
  const mcpHidden = mcpMsgs.find((m) => m.id === 2)?.result?.structuredContent;
  const mcpShown = mcpMsgs.find((m) => m.id === 3)?.result?.structuredContent;
  assert.equal(mcpHidden.threads.some((tItem) => tItem.threadId === sideThreadId), false);
  assert.equal(mcpShown.threads.some((tItem) => tItem.threadId === sideThreadId), true);

  // PreInvocation hook skips newlyFinished side thread (even if IDLE)
  const longDossierMd = [
    `# [${taskId}] 实现后台汇总方案`,
    '',
    '## 背景与目标',
    '完成异步只读后台整理。',
    '',
    '## 解决方案',
    '方案详述：' + '保留完整 Markdown 段落与技术细节。'.repeat(350),
    '',
    '## 处理经过（时间线）',
    `- [2026-12-02 20:55] \`${workerRes.localId}\` 完成前置检查`,
    '',
    '## 当前待办与路线图',
    '- [x] 前置排查',
    '- [ ] 验证合并',
    '',
    '## 关联文档与链接',
    '- (暂无)',
    '',
  ].join('\n');
  const finalAssistantOut = `思考完毕：\n${DOSSIER_BEGIN_MARKER}\n${longDossierMd}${DOSSIER_END_MARKER}`;
  assert.ok(longDossierMd.length > 5000);

  // Test Stop hook (Antigravity normal completion with <truncated> compact log & full transcript_full.jsonl)
  writeTranscriptLogs(
    appDataDir,
    sideConvId,
    [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: 'p' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:02Z', tool_calls: [{ name: 'read_file' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:10Z', content: finalAssistantOut.slice(0, 600), tool_calls: [], truncated_fields: ['content'] },
    ],
    [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: 'p' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:02Z', tool_calls: [{ name: 'read_file' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:10Z', content: finalAssistantOut, tool_calls: [] },
    ],
  );
  ls.conversations[sideConvId].state.runState = 'RUN_STATE_IDLE';

  const stopRes = await runNodeScript(['scripts/hook-handler.mjs', 'Stop'], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId: sideConvId,
      terminationReason: 'NO_TOOL_CALL',
    }),
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: 'test-bg-agy-csrf',
        ANTIGRAVITY_AGENTAPI_EXE: process.env.ANTIGRAVITY_AGENTAPI_EXE,
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
  });
  assert.equal(stopRes.code, 0, stopRes.stderr);

  const settledSide = queryThreadById(db, sideThreadId);
  assert.equal(settledSide.archived, true);
  assert.equal(settledSide.dossierRefreshStatus, 'applied');
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', winners[0].task.taskKey), null);

  // Verify disk file got full untruncated >5000 char markdown
  const diskContent = readFileSync(join(repoDir, '.agents', 'tasks', `${taskId}.md`), 'utf8');
  assert.equal(diskContent, longDossierMd);
  assert.ok(diskContent.length > 5000);

  // Verify PreInvocation on coordinator sees 0 messages & doesn't announce side thread
  const preRes = await runNodeScript(['scripts/hook-handler.mjs', 'PreInvocation'], {
    input: JSON.stringify({
      hookEventName: 'PreInvocation',
      conversationId: coordConvId,
      workspaceRoots: [repoDir],
    }),
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: 'test-bg-agy-csrf',
        ANTIGRAVITY_AGENTAPI_EXE: process.env.ANTIGRAVITY_AGENTAPI_EXE,
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
  });
  assert.equal(preRes.code, 0, preRes.stderr);
  assert.equal(preRes.stdout.includes(sideThreadId), false);
  assert.equal(preRes.stdout.includes('后台汇总'), false);

  // Verify Stop USER_CANCELED path as well
  const rCancelSetup = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'antigravity',
  });
  assert.equal(rCancelSetup.deduplicated, false);
  const cancelConvId = rCancelSetup.backgroundRefresh.conversationId;
  const cancelStopRes = await runNodeScript(['scripts/hook-handler.mjs', 'Stop'], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      terminationReason: 'USER_CANCELED',
      conversationId: cancelConvId,
    }),
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: 'test-bg-agy-csrf',
        ANTIGRAVITY_AGENTAPI_EXE: process.env.ANTIGRAVITY_AGENTAPI_EXE,
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
  });
  assert.equal(cancelStopRes.code, 0, cancelStopRes.stderr);
  const canceledRow = queryThreadById(db, rCancelSetup.backgroundRefresh.threadId);
  assert.equal(canceledRow.archived, true);
  assert.equal(canceledRow.dossierRefreshStatus, 'canceled');

  // Verify SQL archived count, page, fingerprint, digest are completely unpolluted
  assert.equal(countArchivedThreadsByScope(db, winners[0].scopeKey), 0);
  assert.equal(queryArchivedThreadsPage(db, winners[0].scopeKey, { limit: 20 }).length, 0);
  assert.equal(queryArchivedDigestRowsByScope(db, winners[0].scopeKey).length, 0);
  const fp = queryScopeArchivedFingerprintInDb(db, winners[0].scopeKey);
  assert.equal(fp.count, 0);

  // Direct syncCompletionToCoordinator guard test
  const syncInterceptOut = await syncCompletionToCoordinator({
    threadId: rCancelSetup.backgroundRefresh.threadId,
    force: true,
  });
  assert.equal(syncInterceptOut.ok, true);

  // Zero coordinator sends triggered anywhere!
  assert.equal(existsSync(sentLogPath), false);
});

test('Codex bg refresh, handleCodexTurnExit (ok/bad/crash), Stop/probe 0-full-snapshot hotpath, optimistic conflict & apply_background_refresh', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-bg-codex-conflict-');
  const repoDir = join(tempRoot, 'repo-codex');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi-sent.jsonl');
  const codexLog = join(tempRoot, 'codex-inv.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-bg-codex-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const updatedLongBody = `# [tsk-001] Codex Updated\n\n## 背景与目标\n背景更新。\n\n## 解决方案\n${'Codex 长正文汇总说明。'.repeat(380)}\n\n## 处理经过（时间线）\n- [2026-12-02 21:00] 完成 Codex 汇总\n\n## 当前待办与路线图\n- [x] 步骤一\n- [x] 步骤二\n\n## 关联文档与链接\n- [spec](docs/spec.md)\n`;
  const wrappedCodexOut = `${DOSSIER_BEGIN_MARKER}\n${updatedLongBody}${DOSSIER_END_MARKER}`;
  assert.ok(updatedLongBody.length > 5000);

  const mockCodexOk = writeMockCodexCli(tempRoot, {
    invocationLog: codexLog,
    dossierPayload: wrappedCodexOut,
    mode: 'ok',
  });
  const mockCodexBad = writeMockCodexCli(tempRoot, {
    invocationLog: codexLog,
    mode: 'bad_output',
  });
  const mockCodexCrash = writeMockCodexCli(tempRoot, {
    invocationLog: codexLog,
    mode: 'crash',
  });

  saveSettings({
    codex: {
      binaryPath: mockCodexOk,
    },
  });

  const coordConvId = 'conv-coord-codex-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConvId, title: '主控' });
  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    title: 'Codex 冲突与异常恢复测试',
  });
  const taskId = taskRes.task.localId;

  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });

  // 1. Happy path Codex completion (>5KB) via handleCodexTurnExit
  const run1 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'codex',
  });
  const db = openStoreDb();
  const sideId1 = run1.backgroundRefresh.threadId;

  // Wait up to 3s for Codex process exit + handleCodexTurnExit silent finalize
  for (let i = 0; i < 60; i++) {
    const r = queryThreadById(db, sideId1);
    if (r?.archived) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  const settled1 = queryThreadById(db, sideId1);
  assert.equal(settled1.archived, true);
  assert.equal(settled1.dossierRefreshStatus, 'applied');

  const dossierPath = join(repoDir, '.agents', 'tasks', `${taskId}.md`);
  assert.equal(readFileSync(dossierPath, 'utf8'), updatedLongBody);

  // Direct updateTaskDossierSection optimistic check returns conflict without overwriting
  const wrongShaRes = updateTaskDossierSection({
    db,
    task: queryTasksByScope(db, run1.scopeKey)[0],
    baseDir: repoDir,
    scopeKey: run1.scopeKey,
    section: 'full',
    mode: 'replace',
    content: '# Overwrite?\n',
    expectedBaseSha256: 'deadbeef',
  });
  assert.equal(wrongShaRes.ok, false);
  assert.equal(wrongShaRes.conflict, true);
  assert.equal(wrongShaRes.currentSha256, computeDossierContentSha256(updatedLongBody));
  assert.equal(readFileSync(dossierPath, 'utf8'), updatedLongBody);

  // 2. Bad output Codex run -> failed (no_dossier_block / dossier_markers_missing), disk untouched, lock released
  saveSettings({ codex: { binaryPath: mockCodexBad } });
  const runBad = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'codex',
  });
  for (let i = 0; i < 60; i++) {
    if (queryThreadById(db, runBad.backgroundRefresh.threadId)?.archived) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  const dossierBad = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(dossierBad.backgroundRefresh.status, 'failed');
  assert.equal(dossierBad.backgroundRefresh.errorCode, 'dossier_markers_missing');
  assert.equal(readFileSync(dossierPath, 'utf8'), updatedLongBody);
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', taskRes.task.taskKey), null);

  // 3. Crash Codex run (exitCode 2) -> failed (codex_abnormal_exit), lock released
  saveSettings({ codex: { binaryPath: mockCodexCrash } });
  const runCrash = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'codex',
  });
  for (let i = 0; i < 60; i++) {
    if (queryThreadById(db, runCrash.backgroundRefresh.threadId)?.archived) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  const dossierCrash = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(dossierCrash.backgroundRefresh.status, 'failed');
  assert.equal(dossierCrash.backgroundRefresh.errorCode, 'codex_abnormal_exit');
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', taskRes.task.taskKey), null);

  // 4. Simulate optimistic conflict during Antigravity refresh + apply_background_refresh
  const runConflict = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'antigravity',
  });
  const conflictSideId = runConflict.backgroundRefresh.threadId;
  const conflictConvId = runConflict.backgroundRefresh.conversationId;

  // External manual edit while background refresh is running
  const externalEdit = '# [tsk-001] External Edit V1\n\n## 背景与目标\n外部修改内容。\n';
  writeFileSync(dossierPath, externalEdit, 'utf8');
  const externalShaV1 = computeDossierContentSha256(externalEdit);

  // Side thread produces candidate
  const candidateMd = '# [tsk-001] Candidate Consolidation\n\n## 背景与目标\n合并结果。\n\n## 当前待办与路线图\n- [x] 新候选完成\n';
  writeTranscriptLogs(appDataDir, conflictConvId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T02:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-02T02:00:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candidateMd}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[conflictConvId].state.runState = 'RUN_STATE_IDLE';

  // Hotpath performance check: probe + getTaskDossierForScope + apply_background_refresh + dismiss zero full snapshot I/O
  resetDbPerfStats();
  const perf0 = getDbPerfStats();
  const probeOut = await probeTaskDossierRefreshThread(conflictSideId);
  assert.equal(probeOut.finalized, true);

  const conflictView = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(conflictView.backgroundRefresh.status, 'conflict');
  assert.equal(conflictView.backgroundRefresh.hasCandidate, true);
  assert.ok(conflictView.backgroundRefresh.candidateBytes > 0);
  assert.equal(conflictView.backgroundRefresh.currentSha256, externalShaV1);
  assert.equal(readFileSync(dossierPath, 'utf8'), externalEdit);

  // External edit AGAIN -> apply with expectedCurrentSha256=externalShaV1 must 409 conflict
  const externalEditV2 = '# [tsk-001] External Edit V2\n\n## 背景与目标\n二次外部修改。\n';
  writeFileSync(dossierPath, externalEditV2, 'utf8');
  const externalShaV2 = computeDossierContentSha256(externalEditV2);

  await assert.rejects(
    () =>
      executeTaskDossierAction({
        action: 'apply_background_refresh',
        workspacePath: repoDir,
        coordinatorId: coordConvId,
        taskId,
        forceOverwrite: true,
        expectedCurrentSha256: externalShaV1,
      }),
    (err) => err.code === 'dossier_conflict' && err.statusCode === 409 && err.backgroundRefresh?.currentSha256 === externalShaV2,
  );
  assert.equal(readFileSync(dossierPath, 'utf8'), externalEditV2);

  // Apply with matching expectedCurrentSha256=externalShaV2 succeeds atomically
  const appliedRes = await executeTaskDossierAction({
    action: 'apply_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    forceOverwrite: true,
    expectedCurrentSha256: externalShaV2,
  });
  assert.equal(appliedRes.backgroundRefresh.status, 'applied');
  assert.ok(appliedRes.backgroundRefresh.appliedAt);
  assert.equal(readFileSync(dossierPath, 'utf8'), candidateMd);
  assert.equal(appliedRes.dossier.contentSha256, computeDossierContentSha256(candidateMd));
  assert.equal(appliedRes.task.roadmapSummary?.done, 1);

  const dismissedRes = await executeTaskDossierAction({
    action: 'dismiss_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(dismissedRes.backgroundRefresh, null);
  assert.equal(readFileSync(dossierPath, 'utf8'), candidateMd);

  const perf1 = getDbPerfStats();
  assert.equal(perf1.dbFullSnapshotReads - perf0.dbFullSnapshotReads, 0);
  assert.equal(perf1.dbFullSnapshotWrites - perf0.dbFullSnapshotWrites, 0);

  // Verify dispatch failure releases task_dossier_refresh lock cleanly and allows immediate retry
  saveSettings({ codex: { binaryPath: join(tempRoot, 'missing-codex-binary.cmd') } });
  await assert.rejects(
    () =>
      executeTaskDossierAction({
        action: 'refresh_background',
        workspacePath: repoDir,
        coordinatorId: coordConvId,
        taskId,
        engine: 'codex',
      }),
  );
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', taskRes.task.taskKey), null);

  saveSettings({ codex: { binaryPath: mockCodexOk } });
  const retryAfterErr = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'codex',
  });
  assert.equal(retryAfterErr.ok, true);
  for (let i = 0; i < 60; i++) {
    if (queryThreadById(db, retryAfterErr.backgroundRefresh.threadId)?.archived) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(queryThreadById(db, retryAfterErr.backgroundRefresh.threadId).dossierRefreshStatus, 'applied');

  assert.equal(existsSync(sentLogPath), false);
});

test('Review thr-379 regressions: P1-1 dispatching cancel, P1-2 follow-up/link rejection, P1-3 LS 404/alreadyArchived heal, P1-4 same-turn native archive, P2-2 SQL NULL/corrupt JSON', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-bg-thr379-regressions-');
  const repoDir = join(tempRoot, 'repo-reg');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi-sent.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-bg-reg-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordConvId = 'conv-coord-reg-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConvId, title: '主控回归' });
  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    title: '评审回归检查任务',
  });
  const taskId = taskRes.task.localId;
  const taskKey = taskRes.task.taskKey;
  const scopeKey = taskRes.scopeKey;
  const db = openStoreDb();

  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });

  // [P1-1] Phase-1 dispatching lock present (even when historical terminal lastDossierRefresh exists):
  // cancel_background_refresh without threadId must return 409 refresh_dispatching
  updateTaskLastDossierRefreshInDb(db, taskKey, {
    status: 'canceled',
    threadId: 'pt-old-canceled-thr',
    localId: 'thr-900',
    conversationId: 'conv-old-canceled',
    engine: 'antigravity',
    startedAt: '2026-12-02T00:00:00.000Z',
    finishedAt: '2026-12-02T00:01:00.000Z',
  });
  const phase1Token = 'lock-phase1-token';
  const phase1Claim = claimInFlightLockInDb(db, {
    lockKind: 'task_dossier_refresh',
    lockKey: taskKey,
    ownerPid: process.pid,
    claimToken: phase1Token,
    state: 'active',
    meta: { taskKey, taskLocalId: taskId, localId: '', startedAt: new Date().toISOString() },
    nowMs: Date.now(),
    ttlMs: 120_000,
  });
  assert.equal(phase1Claim.claimed, true);

  const dedupPhase1 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(dedupPhase1.deduplicated, true);
  assert.equal(dedupPhase1.backgroundRefresh.status, 'running');
  assert.equal(dedupPhase1.backgroundRefresh.localId, '');

  await assert.rejects(
    () =>
      executeTaskDossierAction({
        action: 'cancel_background_refresh',
        workspacePath: repoDir,
        coordinatorId: coordConvId,
        taskId,
      }),
    (err) => err.statusCode === 409 && err.code === 'refresh_dispatching',
  );
  releaseInFlightLockInDb(db, { lockKind: 'task_dossier_refresh', lockKey: taskKey, claimToken: phase1Token });

  // [P1-2] Reject follow-up sendThreadMessage and task create/link_thread on internal dossier refresh threads
  const rRun = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'antigravity',
  });
  const sideTid1 = rRun.backgroundRefresh.threadId;
  const sideCid1 = rRun.backgroundRefresh.conversationId;

  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: sideTid1,
        workspacePath: repoDir,
        coordinatorId: coordConvId,
        message: 'Do not wake up side thread',
      }),
    /internal/i,
  );
  await assert.rejects(
    () =>
      manageTasks({
        action: 'create',
        workspacePath: repoDir,
        coordinatorId: coordConvId,
        title: 'Illegal link',
        threadIds: [sideTid1],
      }),
    (err) => err.code === 'invalid_request' && err.statusCode === 400,
  );
  await assert.rejects(
    () =>
      manageTasks({
        action: 'link_thread',
        workspacePath: repoDir,
        coordinatorId: coordConvId,
        taskId,
        threadIds: [sideTid1],
      }),
    (err) => err.code === 'invalid_request' && err.statusCode === 400,
  );

  // [P1-4] Same-turn conv.annotations.archived=true + RUN_STATE_IDLE still finalizes instead of skipping!
  const sameTurnMd = `# [${taskId}] Same Turn Archived Finalize\n\n## 背景与目标\n同轮归档不跳过。\n\n## 当前待办与路线图\n- [x] 验证通过\n`;
  writeTranscriptLogs(appDataDir, sideCid1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T03:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-02T03:00:05Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${sameTurnMd}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[sideCid1].state.runState = 'RUN_STATE_IDLE';
  ls.conversations[sideCid1].annotations = { archived: true };

  const afterSameTurn = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(afterSameTurn.backgroundRefresh.status, 'applied');
  assert.equal(afterSameTurn.dossier.content, sameTurnMd);
  assert.equal(queryThreadById(db, sideTid1).dossierRefreshStatus, 'applied');
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', taskKey), null);

  // Archived internal side thread must also reject follow-up sendThreadMessage (never unarchived)
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: sideTid1,
        workspacePath: repoDir,
        coordinatorId: coordConvId,
        message: 'Must not unarchive settled side thread',
      }),
    /internal/i,
  );
  assert.equal(queryThreadById(db, sideTid1).archived, true);

  // [P1-3a] LS HTTP 404 during running -> probe settles as failed (conversation_not_found), archives & releases lock
  const r404Probe = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'antigravity',
  });
  const cid404a = r404Probe.backgroundRefresh.conversationId;
  const tid404a = r404Probe.backgroundRefresh.threadId;
  delete ls.conversations[cid404a];

  const after404Probe = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(after404Probe.backgroundRefresh.status, 'failed');
  assert.equal(after404Probe.backgroundRefresh.errorCode, 'conversation_not_found');
  assert.equal(queryThreadById(db, tid404a).archived, true);
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', taskKey), null);

  // [P1-3b] LS HTTP 404 during cancel_background_refresh -> allows finalize({ canceled: true }) cleanly
  const r404Cancel = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    engine: 'antigravity',
  });
  const cid404b = r404Cancel.backgroundRefresh.conversationId;
  const tid404b = r404Cancel.backgroundRefresh.threadId;
  delete ls.conversations[cid404b];

  const cancel404Out = await executeTaskDossierAction({
    action: 'cancel_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(cancel404Out.backgroundRefresh.status, 'canceled');
  assert.equal(queryThreadById(db, tid404b).archived, true);
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', taskKey), null);

  // [P1-3c] Desynced state (thread archived + settled while task.lastDossierRefresh stayed running + active lock):
  // getTaskDossierForScope / probe heals task.lastDossierRefresh and releases lock!
  updateThreadFieldsOptimistic(
    db,
    sideTid1,
    { dossierRefreshStatus: 'applied', archived: true },
    { nowIso: new Date().toISOString() },
  );
  updateTaskLastDossierRefreshInDb(db, taskKey, {
    status: 'running',
    threadId: sideTid1,
    localId: queryThreadById(db, sideTid1).localId || 'thr-001',
    conversationId: sideCid1,
    engine: 'antigravity',
    startedAt: '2026-12-02T03:00:00.000Z',
  });
  claimInFlightLockInDb(db, {
    lockKind: 'task_dossier_refresh',
    lockKey: taskKey,
    ownerPid: process.pid,
    claimToken: String(queryThreadById(db, sideTid1).dossierRefreshLockToken || 'heal-tok'),
    state: 'active',
    nowMs: Date.now(),
    ttlMs: 120_000,
  });
  const healedView = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  assert.equal(healedView.backgroundRefresh.status, 'applied');
  assert.equal(queryInFlightLock(db, 'task_dossier_refresh', taskKey), null);

  // [P2-2] SQL EXCLUDE_INTERNAL_THREADS_SQL handles extra_json='', malformed JSON, and SQL NULL gracefully
  db.prepare(
    `INSERT INTO threads (thread_id, local_id, display_id, project_seq, workspace_key, workspace_path, repo_root, coordinator_id, conversation_id, engine, thread_type, title, archived, archived_at, created_at, updated_at, extra_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'pt-empty-extra-thr-091',
    'thr-091',
    'thr-091',
    91,
    scopeKey,
    repoDir,
    repoDir,
    coordConvId,
    'conv-empty-extra-91',
    'antigravity',
    'worktree',
    'Archived empty extra',
    1,
    '2026-12-02T04:00:00.000Z',
    '2026-12-02T03:50:00.000Z',
    '2026-12-02T04:00:00.000Z',
    '',
  );
  db.prepare(
    `INSERT INTO threads (thread_id, local_id, display_id, project_seq, workspace_key, workspace_path, repo_root, coordinator_id, conversation_id, engine, thread_type, title, archived, archived_at, created_at, updated_at, extra_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'pt-bad-json-thr-092',
    'thr-092',
    'thr-092',
    92,
    scopeKey,
    repoDir,
    repoDir,
    coordConvId,
    'conv-bad-json-92',
    'antigravity',
    'worktree',
    'Archived corrupt JSON extra',
    1,
    '2026-12-02T04:01:00.000Z',
    '2026-12-02T03:51:00.000Z',
    '2026-12-02T04:01:00.000Z',
    '{corrupt-json',
  );

  assert.equal(countArchivedThreadsByScope(db, scopeKey), 2);
  assert.equal(queryArchivedThreadsPage(db, scopeKey, { limit: 20 }).length, 2);
  assert.equal(queryArchivedDigestRowsByScope(db, scopeKey).length, 2);
  assert.equal(queryScopeArchivedFingerprintInDb(db, scopeKey).count, 2);
  assert.equal(countArchivedThreadsByScope(db, scopeKey, { includeInternal: true }), 5);

  // Relaxed nullable schema check for literal extra_json IS NULL branch
  const memDb = new DatabaseSync(':memory:');
  try {
    const tableDdls = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL")
      .all();
    for (const { name, sql } of tableDdls) {
      if (name === 'threads') {
        memDb.exec(sql.replace(/extra_json\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'\{\}'/i, 'extra_json TEXT'));
      } else {
        memDb.exec(sql);
      }
    }
    const insMem = memDb.prepare(
      `INSERT INTO threads (thread_id, local_id, display_id, project_seq, workspace_key, workspace_path, repo_root, coordinator_id, conversation_id, engine, thread_type, title, archived, archived_at, created_at, updated_at, extra_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insMem.run('pt-m1', 'thr-001', 'thr-001', 1, scopeKey, repoDir, repoDir, coordConvId, 'c-m1', 'antigravity', 'worktree', 'NULL extra', 1, '2026-12-02T04:00:00Z', '2026-12-02T03:50:00Z', '2026-12-02T04:00:00Z', null);
    insMem.run('pt-m2', 'thr-002', 'thr-002', 2, scopeKey, repoDir, repoDir, coordConvId, 'c-m2', 'antigravity', 'worktree', 'Broken JSON', 1, '2026-12-02T04:01:00Z', '2026-12-02T03:51:00Z', '2026-12-02T04:01:00Z', '{bad');
    insMem.run('pt-m3', 'thr-003', 'thr-003', 3, scopeKey, repoDir, repoDir, coordConvId, 'c-m3', 'antigravity', 'readonly', 'Internal bg', 1, '2026-12-02T04:02:00Z', '2026-12-02T03:52:00Z', '2026-12-02T04:02:00Z', JSON.stringify({ purpose: THREAD_PURPOSE_TASK_DOSSIER_REFRESH }));

    assert.equal(countArchivedThreadsByScope(memDb, scopeKey), 2);
    assert.equal(queryArchivedThreadsPage(memDb, scopeKey, { limit: 20 }).length, 2);
    assert.equal(queryArchivedDigestRowsByScope(memDb, scopeKey).length, 2);
    assert.equal(queryScopeArchivedFingerprintInDb(memDb, scopeKey).count, 2);
    assert.equal(countArchivedThreadsByScope(memDb, scopeKey, { includeInternal: true }), 3);
  } finally {
    memDb.close();
  }

  assert.equal(existsSync(sentLogPath), false);
});

test('Issue #97 Layer 1: 175KB dossier + 250 threads stays <= 96KB, top-2KB contract, skeletonization, newest-first incremental watermark, & UTF-8 codepoint safety', () => {
  // 1. Codepoint-safe multibyte UTF-8 truncation: CJK (3-byte) + emoji surrogate pairs (4-byte) -> zero U+FFFD
  const multiSample = '中文前缀😀🚀混合文本🎉结尾';
  for (let limit = 0; limit <= Buffer.byteLength(multiSample, 'utf8') + 2; limit += 1) {
    const out = truncateUtf8ToBytes(multiSample, limit);
    assert.ok(Buffer.byteLength(out, 'utf8') <= limit, `Byte limit ${limit} exceeded`);
    assert.equal(out.includes('\uFFFD'), false, `Replacement char U+FFFD produced at limit=${limit}`);
  }

  // 2. Reproduce #97: 175 KB Chinese dossier + 250 linked threads
  const longLine = `- [2026-12-01] 处理多线程协作节点验证回归记录以及中文摘要信息_${'详情内容'.repeat(25)}`;
  const timelineBlock = Array.from({ length: 480 }, (_, idx) => `${longLine}_#${idx + 1}`).join('\n');
  const hugeDossier = [
    '# [tsk-097] 超大任务档案与多关联线程汇总测试 🚀',
    '',
    '## 背景与目标',
    '核心目标是防止超大中文任务档案和大量历史线程撑爆 192KB AgentAPI 限制并丢失输出标记😀。',
    '',
    '## 解决方案',
    '采用 96KB 总预算、顶部 2KB 前置输出契约、大档案骨架化与增量水位线分层渲染。',
    '',
    '## 处理经过（时间线）',
    timelineBlock,
    '',
    '## 当前待办与路线图',
    '- [x] 完成根因定位 (thr-001)',
    '- [ ] 实现 Phase 1 防线 (thr-250)',
    '',
    '## 关联文档与链接',
    '- **Architecture**: `docs/arch.md`',
    '',
  ].join('\n');
  assert.ok(
    Buffer.byteLength(hugeDossier, 'utf8') > 160 * 1024,
    'Fixture dossier must exceed 160 KB to stress-test #97 skeletonization',
  );

  // Supply unsorted 250 linked threads (oldest first, newest = thr-250)
  const unsortedThreads = Array.from({ length: 250 }, (_, idx) => {
    const num = idx + 1;
    const day = String(1 + Math.floor(idx / 12)).padStart(2, '0');
    const hour = String(idx % 24).padStart(2, '0');
    const ts = `2026-12-${day}T${hour}:00:00.000Z`;
    return {
      threadId: `pt-demo-thr-${String(num).padStart(3, '0')}`,
      localId: `thr-${String(num).padStart(3, '0')}`,
      projectSeq: num,
      title: `Worker task #${num} 中文主题`,
      engine: 'codex',
      archived: num <= 240,
      lastCompletedAt: ts,
      updatedAt: ts,
      completionSummary: `完成第 ${num} 项任务改造与全量测试验证：${'细节'.repeat(40)}`,
    };
  });

  const promptFull = buildDossierRefreshPrompt({
    task: {
      taskKey: 'pt-demo-tsk-097',
      localId: 'tsk-097',
      title: '超大任务档案与多关联线程汇总测试',
      status: 'active',
      labels: [],
    },
    dossierContent: hugeDossier,
    briefPath: '.agents/tasks/tsk-097.md',
    linkedThreads: unsortedThreads,
    locale: 'zh-CN',
  });

  const promptBytes = Buffer.byteLength(promptFull, 'utf8');
  assert.equal(MAX_DOSSIER_REFRESH_PROMPT_BYTES, 96 * 1024);
  assert.ok(promptBytes <= 96 * 1024, `Prompt exceeded 96KB cap: ${promptBytes}`);
  assert.equal(promptFull.includes('\uFFFD'), false, 'Prompt must contain zero U+FFFD replacement chars');

  // Output markers MUST live inside the first 2 KB of prompt
  const top2Kb = truncateUtf8ToBytes(promptFull, 2048);
  assert.ok(top2Kb.includes(DOSSIER_BEGIN_MARKER), 'BEGIN marker contract must be within top 2 KB');
  assert.ok(top2Kb.includes(DOSSIER_END_MARKER), 'END marker contract must be within top 2 KB');

  // Triggered skeletonization instead of dumping raw 175KB timeline
  assert.ok(promptFull.includes('大档案自适应骨架化'));
  assert.ok(promptFull.includes('thr-250'), 'Newest thread thr-250 must appear prominently');
  assert.ok(
    promptFull.indexOf('thr-250') < promptFull.indexOf('thr-240'),
    'Newest threads must be sorted strictly newest-first',
  );
  assert.ok(promptFull.includes('其余') && promptFull.includes('已省略'), 'Truncated history count summary must appear');

  // 3. Incremental watermark (lastSuccessfulRefreshAt) prioritizes delta threads and compacts historical items
  const watermarkTs = '2026-12-20T00:00:00.000Z';
  const promptDelta = buildDossierRefreshPrompt({
    task: {
      taskKey: 'pt-demo-tsk-097',
      localId: 'tsk-097',
      title: '超大任务档案与多关联线程汇总测试',
      status: 'active',
    },
    dossierContent: hugeDossier,
    briefPath: '.agents/tasks/tsk-097.md',
    linkedThreads: unsortedThreads,
    locale: 'zh-CN',
    lastSuccessfulRefreshAt: watermarkTs,
  });
  assert.ok(Buffer.byteLength(promptDelta, 'utf8') <= 96 * 1024);
  assert.ok(promptDelta.includes(watermarkTs));
  assert.ok(promptDelta.includes('完成第 250 项任务改造'));
  assert.equal(promptDelta.includes('完成第 10 项任务改造'), false, 'Historical pre-watermark thread summary must be compacted/omitted');
});

test('Issue #97 fallback parsing forces pending_review + failed/canceled never advance lastSuccessfulRefreshAt + 4 timing avoidance guards', async (t) => {
  assert.equal(DOSSIER_AUTO_REFRESH_DEFAULTS.mode, 'complete_only');

  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-i97-guards-');
  const repoDir = join(tempRoot, 'repo-i97');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-i97-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordConv = 'conv-coord-i97-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '主控 #97' });
  const scopeKey = normalizeKey(repoDir);
  const db = openStoreDb();

  // Disable requireReview so fallback parsing forcing pending_review is tested unequivocally
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'milestone', requireReview: false, cooldownMs: 60_000 },
  });

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    title: '#97 验证任务',
  });
  const taskId = created.task.localId;
  const taskKey = created.task.taskKey;
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${taskId}.md`);

  // A. Direct extractDossierBlockFromText fallback checks
  const validFiveSectionNoMarker = [
    `# [${taskId}] #97 验证任务`,
    '',
    '- **任务 ID**: `tsk-001`',
    '',
    '## 背景与目标',
    '降级解析正文',
    '',
    '## 解决方案',
    '方案内容',
    '',
    '## 处理经过（时间线）',
    '- [2026-12-10] 降级验证',
    '',
    '## 当前待办与路线图',
    '- [ ] 验证降级解析进入 pending_review',
    '',
    '## 关联文档与链接',
    '- _暂无_',
    '',
  ].join('\n');

  const extFallback = extractDossierBlockFromText(validFiveSectionNoMarker, {
    expectedTaskLocalId: taskId,
  });
  assert.equal(extFallback.ok, true);
  assert.equal(extFallback.fallbackParsed, true);
  assert.equal(extFallback.hasBeginMarker, false);
  assert.equal(extFallback.hasEndMarker, false);

  // Wrong taskId or unclosed fence MUST still fail dossier_markers_missing
  assert.equal(
    extractDossierBlockFromText(validFiveSectionNoMarker, { expectedTaskLocalId: 'tsk-999' }).errorCode,
    'dossier_markers_missing',
  );
  assert.equal(
    extractDossierBlockFromText(`${validFiveSectionNoMarker}\n\`\`\`js\nunclosed fence`, {
      expectedTaskLocalId: taskId,
    }).errorCode,
    'dossier_markers_missing',
  );

  // B. Seed a prior successful refresh, then verify markerless fallback -> pending_review & canceled preserves lastSuccessfulRefreshAt
  const prevSuccessIso = '2026-12-01T10:00:00.000Z';
  updateTaskLastDossierRefreshInDb(db, taskKey, {
    status: 'applied',
    appliedAt: prevSuccessIso,
    finishedAt: prevSuccessIso,
    lastSuccessfulRefreshAt: prevSuccessIso,
  });

  const started1 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  assert.equal(started1.backgroundRefresh.status, 'running');
  assert.ok(started1.backgroundRefresh.promptBytes > 0);
  assert.equal(started1.backgroundRefresh.refreshProtocol, 'full_v1');
  assert.equal(started1.backgroundRefresh.lastSuccessfulRefreshAt, prevSuccessIso);

  const sideCid1 = started1.backgroundRefresh.conversationId;
  const sideTid1 = started1.backgroundRefresh.threadId;
  const tx1 = writeTranscriptLogs(appDataDir, sideCid1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-10T01:00:00Z', content: 'refresh' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-10T01:00:05Z', content: validFiveSectionNoMarker, tool_calls: [] },
  ]);
  ls.conversations[sideCid1].state.runState = 'RUN_STATE_IDLE';

  // While running, manageTaskTodos MUST NOT be blocked by dossier_refresh_running!
  const whileRunningTodo = await manageTaskTodos({
    action: 'insert',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
    text: 'Concurrent coordinator todo during running refresh',
  });
  assert.equal(whileRunningTodo.ok, true);
  const diskWithConcurrentTodo = readFileSync(dossierPath, 'utf8');

  const fin1 = await finalizeTaskDossierRefreshThread({
    threadId: sideTid1,
    transcriptPath: tx1,
  });
  assert.equal(fin1.backgroundRefresh.status, 'pending_review', 'Markerless fallback output must NEVER auto-apply over disk');
  assert.equal(fin1.backgroundRefresh.fallbackParsed, true);
  assert.equal(fin1.backgroundRefresh.hasBeginMarker, false);
  assert.equal(fin1.backgroundRefresh.hasEndMarker, false);
  assert.equal(fin1.backgroundRefresh.refreshProtocol, 'full_v1');
  assert.ok(fin1.backgroundRefresh.promptBytes > 0);
  assert.ok(fin1.backgroundRefresh.rawOutputBytes > 0);
  assert.equal(fin1.backgroundRefresh.lastSuccessfulRefreshAt, prevSuccessIso, 'pending_review must NOT advance lastSuccessfulRefreshAt');
  assert.equal(readFileSync(dossierPath, 'utf8'), diskWithConcurrentTodo, 'Fallback output must leave disk file untouched');

  await executeTaskDossierAction({
    action: 'dismiss_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  const started2 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  const finCanceled = await finalizeTaskDossierRefreshThread({
    threadId: started2.backgroundRefresh.threadId,
    canceled: true,
  });
  assert.equal(finCanceled.backgroundRefresh.status, 'canceled');
  assert.equal(finCanceled.backgroundRefresh.lastSuccessfulRefreshAt, prevSuccessIso, 'canceled refresh must NOT advance lastSuccessfulRefreshAt');

  // C. Timing Avoidance Guards A, B, C via createTaskService
  const w1 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordConv,
    title: 'Substantive Feature Work',
    taskPrompt: 'Implement module',
    createWorktree: true,
    taskId,
  });
  const finishTimeMs = Date.now() - 300_000;
  const finishIso = new Date(finishTimeMs).toISOString();
  updateThreadFieldsOptimistic(
    db,
    w1.threadId,
    {
      archived: true,
      lastCompletedAt: finishIso,
      archivedAt: finishIso,
      updatedAt: finishIso,
      toolStepCount: 3,
      lastSummary: 'Completed module',
    },
    { nowIso: finishIso },
  );

  // Place manual write & cooldown timestamps well outside 120s quiet window and cooldown window,
  // with failed refresh AFTER w1 to prove failed finishedAt does not mask w1 delta
  db.prepare(
    `UPDATE tasks SET extra_json = json_set(extra_json, '$.lastDossierAutoTriggerAt', ?, '$.lastManualOrCoordWriteAt', ?, '$.lastCoordinatorSyncedAt', ?) WHERE task_key = ?`,
  ).run(
    new Date(finishTimeMs - 360_000).toISOString(),
    new Date(finishTimeMs - 360_000).toISOString(),
    new Date(finishTimeMs - 360_000).toISOString(),
    taskKey,
  );
  updateTaskLastDossierRefreshInDb(db, taskKey, {
    status: 'failed',
    startedAt: new Date(finishTimeMs - 360_000).toISOString(),
    finishedAt: new Date(finishTimeMs + 60_000).toISOString(),
    lastSuccessfulRefreshAt: prevSuccessIso,
  });

  let coordRunningFlag = true;
  let dispatchAttempts = 0;
  const svcWithGuards = createTaskService({
    loadRegistry: () => loadRegistry({ bypassCache: true }),
    mutateRegistry: () => {},
    resolveProjectScope: async () => ({ scopeKey, baseDir: repoDir, projectId: '' }),
    resolveScopedThreadTarget: async () => null,
    assertNotRetiredCoordinator: () => {},
    decorateThreadRecord: (r) => r,
    toCompactThreadRecord: (r) => r,
    getThreadDisplayId: (r) => r?.localId || r?.threadId || '',
    hasPendingCleanupWorktree: () => false,
    parseAndValidateRawScopeInputs: (p) => ({
      rawWsPath: p.workspacePath || '',
      rawWsKey: '',
      rawCoordId: p.coordinatorId || '',
      rawConvId: '',
      rawProjId: '',
    }),
    finalizeAuthorizedCoordinatorScope: async () => ({ registeredCoordId: coordConv }),
    assertValidConversationIdFormat: () => {},
    lookupCoordinatorForScope: () => ({
      key: scopeKey,
      conversationId: coordConv,
      repoRoot: repoDir,
      workspacePath: repoDir,
    }),
    inferScopeKeyFromRegistry: () => scopeKey,
    archiveThread: async () => ({}),
    inspectThreadRunningState: async () => ({}),
    dispatchThread: async () => {
      dispatchAttempts += 1;
      return {
        threadId: `pt-mock-side-${dispatchAttempts}`,
        conversationId: `conv-mock-side-${dispatchAttempts}`,
        localId: 'thr-mock',
      };
    },
    probeCoordinatorLiveState: async () => {
      if (coordRunningFlag === 'throw') throw new Error('LS offline');
      return { isRunning: coordRunningFlag };
    },
    getEffectiveDossierAutoRefreshSettings: () => ({
      mode: 'milestone',
      cooldownMs: 60_000,
      requireReview: false,
    }),
    resolveAppLocale: () => 'zh-CN',
    useSqliteDirect: true,
  });

  // Guard A: coordinator_running -> skips cleanly!
  const resGuardA = await svcWithGuards.maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, w1.threadId),
    nowMs: Date.now(),
  });
  assert.equal(resGuardA.scheduled, false);
  assert.equal(resGuardA.reason, 'coordinator_running');
  assert.equal(dispatchAttempts, 0);

  // Guard B: 120s recent_manual_write quiet window after coordinator write!
  coordRunningFlag = false;
  db.prepare(
    `UPDATE tasks SET extra_json = json_set(extra_json, '$.lastManualOrCoordWriteAt', ?) WHERE task_key = ?`,
  ).run(new Date(Date.now() - 10_000).toISOString(), taskKey);
  const resGuardB = await svcWithGuards.maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_archived',
    worktreeRemoved: true,
    thread: queryThreadById(db, w1.threadId),
    nowMs: Date.now(),
  });
  assert.equal(resGuardB.scheduled, false);
  assert.equal(resGuardB.reason, 'recent_manual_write');
  assert.ok(resGuardB.retryAfterMs > 0);
  assert.equal(dispatchAttempts, 0);

  // Guard C: after 120s quiet window expires, if lastCoordinatorSyncedAt >= w1 finishedAt -> no_substantive_delta!
  const afterQuietNowMs = Date.now() + 180_000;
  db.prepare(
    `UPDATE tasks SET extra_json = json_set(extra_json, '$.lastManualOrCoordWriteAt', ?, '$.lastCoordinatorSyncedAt', ?) WHERE task_key = ?`,
  ).run(
    new Date(finishTimeMs - 360_000).toISOString(),
    new Date(finishTimeMs + 30_000).toISOString(),
    taskKey,
  );
  const resGuardC = await svcWithGuards.maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, w1.threadId),
    nowMs: afterQuietNowMs,
  });
  assert.equal(resGuardC.scheduled, false);
  assert.equal(resGuardC.reason, 'no_substantive_delta');
  assert.equal(dispatchAttempts, 0);

  // Probe Fail-Open & Failed Non-Advancement: probe throwing + failed refresh after w1 still lets w1 schedule cleanly!
  coordRunningFlag = 'throw';
  db.prepare(
    `UPDATE tasks SET extra_json = json_set(extra_json, '$.lastCoordinatorSyncedAt', ?) WHERE task_key = ?`,
  ).run(new Date(finishTimeMs - 360_000).toISOString(), taskKey);
  const resFailOpen = await svcWithGuards.maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, w1.threadId),
    nowMs: afterQuietNowMs + 60_000,
  });
  assert.equal(
    resFailOpen.scheduled,
    true,
    'Failed refresh must not advance watermark & probe error must fail-open',
  );
  assert.equal(dispatchAttempts, 1);

  assert.equal(existsSync(sentLogPath), false);

  // D. R1 P2-8: Guard B tolerates monotonic nextIsoAfter timestamp slightly ahead of Date.now()
  const guardBMsgTime = Date.now();
  db.prepare(
    `UPDATE tasks SET extra_json = json_set(extra_json, '$.lastManualOrCoordWriteAt', ?) WHERE task_key = ?`,
  ).run(new Date(guardBMsgTime + 5).toISOString(), taskKey);
  const resGuardBMonotonic = await svcWithGuards.maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, w1.threadId),
    nowMs: guardBMsgTime,
  });
  assert.equal(resGuardBMonotonic.scheduled, false);
  assert.equal(resGuardBMonotonic.reason, 'recent_manual_write');
  assert.ok(resGuardBMonotonic.retryAfterMs > 0 && resGuardBMonotonic.retryAfterMs <= 120_000);
});

test('R1 P2-11: >32KB skeleton auto-closes truncated fenced code blocks & sorts mixed-timezone linked threads numerically', () => {
  const bigBgLines = [
    'Overview before code block.',
    '```js',
    ...Array.from({ length: 45 }, (_, i) => `const value${i} = ${i}; // padding line for truncation test`),
    '```',
  ];
  const bigTlLines = [
    ...Array.from({ length: 40 }, (_, i) => `- [2026-01-${String((i % 28) + 1).padStart(2, '0')}] Extra pad `.padEnd(900, 'x')),
    '- [2026-01-29] Entry with fence sliced in tail',
    '  ```sh',
    ...Array.from({ length: 18 }, (_, i) => `  echo "step ${i}"`),
    '  ```',
    '- [2026-01-30] Final timeline bullet',
  ];
  const oversizedDossier = [
    '# [tsk-010] Large Skeleton Fences',
    '',
    '## 背景与目标',
    '',
    ...bigBgLines,
    '',
    '## 解决方案',
    '',
    '```python',
    ...Array.from({ length: 45 }, (_, i) => `print("solution line ${i} payload")`),
    '```',
    '',
    '## 处理经过',
    '',
    ...bigTlLines,
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Keep skeleton balanced',
    '',
    '## 关联文档与链接',
    '',
    '- _暂无_',
    '',
  ].join('\n');
  assert.ok(Buffer.byteLength(oversizedDossier, 'utf8') > 32 * 1024);

  const threadsMixedTz = [
    { threadId: 'thr-utc', localId: 'thr-001', projectSeq: 1, title: 'UTC Earlier', updatedAt: '2026-05-01T10:00:00.000Z' },
    // 2026-05-01T18:30:00+08:00 == 2026-05-01T10:30:00Z (NEWER than 10:00Z, though string '18' vs '10' varies across formats!)
    { threadId: 'thr-tz', localId: 'thr-002', projectSeq: 2, title: 'Offset Newer', updatedAt: '2026-05-01T18:30:00+08:00' },
  ];

  const prompt = buildDossierRefreshPrompt({
    task: { taskKey: 'task_test', localId: 'tsk-010', title: 'Large Skeleton Fences' },
    dossierContent: oversizedDossier,
    briefPath: '.agents/tasks/tsk-010.md',
    linkedThreads: threadsMixedTz,
    locale: 'zh-CN',
  });

  assert.ok(Buffer.byteLength(prompt, 'utf8') <= MAX_DOSSIER_REFRESH_PROMPT_BYTES);
  const startThreadsIdx = prompt.indexOf('## 关联线程增量窗口与摘要');
  const skeletonPart = prompt.slice(prompt.indexOf('## 当前任务档案骨架'), startThreadsIdx);
  let fence = null;
  for (const line of skeletonPart.split('\n')) {
    fence = stepFenceState(line, fence);
  }
  assert.equal(fence, null, 'Truncated skeleton sections must leave all Markdown code fences closed');

  const idxNewer = prompt.indexOf('Offset Newer');
  const idxEarlier = prompt.indexOf('UTC Earlier');
  assert.ok(idxNewer > 0 && idxEarlier > 0 && idxNewer < idxEarlier, 'Mixed-timezone threads must sort numerically newest-first');
});

test('R2 P2-2: <= 32KB dossier with inner fences uses dynamic backtick outer fence & stays fence-balanced under budget clipping', () => {
  const dossierWithFences = [
    '# [tsk-011] Dynamic Backtick Wrapper',
    '',
    '## 背景与目标',
    '',
    'Context before nested backticks.',
    '',
    '## 解决方案',
    '',
    '````markdown',
    '```js',
    'const sample = "nested 3-backtick inside 4-backtick";',
    '```',
    '````',
    '',
    '```python',
    'print("dangling fence would break static triple fence if unbalanced")',
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Verify dynamic 5-backtick outer wrapper',
    '',
    '## 关联文档与链接',
    '',
    '- _暂无_',
    '',
  ].join('\n');
  assert.ok(Buffer.byteLength(dossierWithFences, 'utf8') <= 32 * 1024);

  const promptSimple = buildDossierRefreshPrompt({
    task: { taskKey: 'task_f1', localId: 'tsk-011', title: 'Dynamic Backtick Wrapper' },
    dossierContent: dossierWithFences,
    briefPath: '.agents/tasks/tsk-011.md',
    locale: 'zh-CN',
  });
  assert.ok(promptSimple.includes('`````markdown\n# [tsk-011] Dynamic Backtick Wrapper'), 'Must wrap 4-backtick dossier with 5-backtick outer fence');
  assert.ok(hasBalancedMarkdownFences(promptSimple), 'Prompt must remain fence-balanced with nested/unclosed inner backticks');

  // Force budget-clip path: ~30KB <= 32KB dossier + saturated 36KB threads + 4KB docs + 4KB header -> > 96KB? Add large 30KB dossier + max buckets to exercise clip path too
  const near32KbBody = [
    '# [tsk-012] Near 32KB Clip Balance',
    '',
    '## 背景与目标',
    '',
    '````markdown',
    ...Array.from({ length: 140 }, (_, i) => `- item ${i} ${'a'.repeat(180)}`),
    '````',
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Final task line',
  ].join('\n');
  assert.ok(Buffer.byteLength(near32KbBody, 'utf8') <= 32 * 1024);
  const promptClipped = buildDossierRefreshPrompt({
    task: { taskKey: 'task_f2', localId: 'tsk-012', title: 'Near 32KB Clip Balance', issueRef: '#97' },
    dossierContent: near32KbBody,
    briefPath: '.agents/tasks/tsk-012.md',
    linkedThreads: Array.from({ length: 120 }, (_, i) => ({
      threadId: `thr-${i}`,
      localId: `thr-${String(i + 1).padStart(3, '0')}`,
      projectSeq: i + 1,
      title: `Thread ${i + 1} ${'z'.repeat(80)}`,
      completionSummary: '```sh\n' + 'x'.repeat(220),
      updatedAt: `2026-06-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
    })),
    locale: 'zh-CN',
  });
  assert.ok(Buffer.byteLength(promptClipped, 'utf8') <= MAX_DOSSIER_REFRESH_PROMPT_BYTES);
  assert.ok(hasBalancedMarkdownFences(promptClipped), 'Clipped prompt must remain strictly fence-balanced');
});
