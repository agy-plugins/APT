import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  closeStoreDb,
  openStoreDb,
  queryTasksByKeys,
  queryThreadById,
  updateThreadFieldsOptimistic,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  executeTaskDossierAction,
  finalizeTaskDossierRefreshThread,
  getTaskDossierForScope,
  initCoordinator,
  manageTasks,
  manageTaskTodos,
  probeTaskDossierRefreshThread,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveSettings,
} from '../lib/store.mjs';
import {
  applyDossierDeltaToMarkdown,
  buildDossierRefreshPrompt,
  computeDossierContentSha256,
  DOSSIER_BEGIN_MARKER,
  DOSSIER_DELTA_BEGIN_MARKER,
  DOSSIER_DELTA_END_MARKER,
  DOSSIER_END_MARKER,
  DOSSIER_REFRESH_MODES,
  extractDossierRefreshOutput,
  hasBalancedMarkdownFences,
  healTaskLastDossierRefreshFromArchivedThread,
  isTaskDossierEmptyOrTemplate,
  MAX_DOSSIER_REFRESH_PROMPT_BYTES,
  normalizeKey,
  resolveTaskDossierDraftPath,
  scanTaskDossierTodos,
  truncateUtf8ToBytes,
} from '../lib/tasks.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createTempEnv(t, prefix = 'pt-delta-merge-') {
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
  writeFileSync(join(repoDir, 'README.md'), '# Delta Merge Demo\n', 'utf8');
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

function startMockLs(t) {
  let seq = 0;
  const conversations = {};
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
        const cid = `conv-delta-${seq}`;
        conversations[cid] = {
          id: cid,
          state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() },
          annotations: {},
        };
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
      });
    });
  });
}

function writeTranscriptLogs(appDataDir, convId, steps) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
    'utf8',
  );
  writeFileSync(
    join(logsDir, 'transcript_full.jsonl'),
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
    'utf8',
  );
  return join(logsDir, 'transcript.jsonl');
}

function wrapDeltaJson(obj) {
  return `${DOSSIER_DELTA_BEGIN_MARKER}\n${JSON.stringify(obj)}\n${DOSSIER_DELTA_END_MARKER}`;
}

test('Phase 2.1: smart mode selection (delta vs full), 96KB prompt cap, top-2KB delta markers, & complete todoId context', async (t) => {
  assert.equal(DOSSIER_DELTA_BEGIN_MARKER, '<!-- APT_DOSSIER_DELTA_BEGIN -->');
  assert.equal(DOSSIER_DELTA_END_MARKER, '<!-- APT_DOSSIER_DELTA_END -->');
  assert.deepEqual([...DOSSIER_REFRESH_MODES].sort(), ['delta', 'full']);

  const env = createTempEnv(t, 'pt-delta-mode-');
  const repoDir = join(env.tempRoot, 'repo-mode');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-delta-mode';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(
    env.tempRoot,
    join(env.tempRoot, 'agentapi.log'),
  );

  const coordConv = 'conv-coord-delta-mode';
  ls.conversations[coordConv] = { id: coordConv, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '主控' });
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', requireReview: false, cooldownMs: 60_000 },
  });

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    title: 'Delta 模式判定与 Prompt 契约测试',
  });
  const taskId = created.task.localId;
  const db = openStoreDb();

  // 1. Fresh template initialized by `init` is empty template -> auto-selects `full` (`full_v1`)
  const initRes = await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  assert.equal(isTaskDossierEmptyOrTemplate(initRes.dossier.content), true);

  const runEmpty = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  assert.equal(runEmpty.backgroundRefresh.refreshMode, 'full');
  assert.equal(runEmpty.backgroundRefresh.refreshProtocol, 'full_v1');
  const rowEmpty = queryThreadById(db, runEmpty.backgroundRefresh.threadId, { includeTaskPrompt: true });
  assert.ok(truncateUtf8ToBytes(rowEmpty.taskPrompt, 2048).includes(DOSSIER_BEGIN_MARKER));
  await finalizeTaskDossierRefreshThread({
    threadId: runEmpty.backgroundRefresh.threadId,
    canceled: true,
  });

  // 2. Add real todo content -> non-empty dossier auto-selects `delta` (`delta_v1`)
  await manageTaskTodos({
    action: 'insert',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
    items: [
      { text: 'Verify Delta Prompt Top Contract' },
      { text: 'Verify Complete TodoId List' },
    ],
  });
  const dossierNow = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  assert.equal(isTaskDossierEmptyOrTemplate(dossierNow.dossier.content), false);

  const runDelta = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  assert.equal(runDelta.backgroundRefresh.refreshMode, 'delta');
  assert.equal(runDelta.backgroundRefresh.refreshProtocol, 'delta_v1');
  const rowDelta = queryThreadById(db, runDelta.backgroundRefresh.threadId, { includeTaskPrompt: true });
  const deltaTop2Kb = truncateUtf8ToBytes(rowDelta.taskPrompt, 2048);
  assert.ok(deltaTop2Kb.includes(DOSSIER_DELTA_BEGIN_MARKER), 'Delta BEGIN must live within top 2 KB');
  assert.ok(deltaTop2Kb.includes(DOSSIER_DELTA_END_MARKER), 'Delta END must live within top 2 KB');
  for (const td of dossierNow.dossier.todos) {
    assert.ok(rowDelta.taskPrompt.includes(td.todoId), `Delta prompt must include exact todoId ${td.todoId}`);
  }
  await finalizeTaskDossierRefreshThread({
    threadId: runDelta.backgroundRefresh.threadId,
    canceled: true,
  });

  // 3. Explicit refreshMode='full' overrides delta default on non-empty dossier; invalid throws 400
  const runForcedFull = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
    refreshMode: 'full',
  });
  assert.equal(runForcedFull.backgroundRefresh.refreshMode, 'full');
  assert.equal(runForcedFull.backgroundRefresh.refreshProtocol, 'full_v1');
  await finalizeTaskDossierRefreshThread({
    threadId: runForcedFull.backgroundRefresh.threadId,
    canceled: true,
  });

  await assert.rejects(
    () =>
      executeTaskDossierAction({
        action: 'refresh_background',
        workspacePath: repoDir,
        coordinatorId: coordConv,
        taskId,
        refreshMode: 'invalid_mode',
      }),
    (err) => err?.code === 'invalid_request' && err?.statusCode === 400,
  );

  // 4. Stress 170KB dossier + 40 todos + 250 threads in `delta` mode -> <= 96KB, 0 U+FFFD, balanced fences, all todoIds present
  const hugeTl = Array.from(
    { length: 450 },
    (_, i) => `- [2026-12-01] 长中文时间线节点记录 #${i + 1} ${'详情说明'.repeat(28)}`,
  ).join('\n');
  const todoLines = Array.from(
    { length: 40 },
    (_, i) => `- [${i % 2 === 0 ? 'x' : ' '}] 核验增量任务项 #${i + 1}`,
  ).join('\n');
  const bigDossier = [
    `# [${taskId}] 超大档案 Delta 预算验证 🚀`,
    '',
    '## 背景与目标',
    '```js\nconst keepBalanced = true;\n```',
    '',
    '## 解决方案',
    '采用结构化增量协议。',
    '',
    '## 处理经过（时间线）',
    hugeTl,
    '',
    '## 当前待办与路线图',
    todoLines,
    '',
    '## 关联文档与链接',
    '- **Architecture**: `docs/arch.md`',
    '',
  ].join('\n');
  const bigTodos = scanTaskDossierTodos(bigDossier).todos;
  assert.equal(bigTodos.length, 40);

  const manyThreads = Array.from({ length: 250 }, (_, idx) => ({
    threadId: `pt-big-${idx + 1}`,
    localId: `thr-${String(idx + 1).padStart(3, '0')}`,
    projectSeq: idx + 1,
    title: `线程 ${idx + 1} 处理记录`,
    completionSummary: `完成子模块 ${idx + 1}：${'描述'.repeat(30)}`,
    updatedAt: `2026-12-${String(1 + Math.floor(idx / 12)).padStart(2, '0')}T${String(idx % 24).padStart(2, '0')}:00:00.000Z`,
  }));

  const deltaPrompt = buildDossierRefreshPrompt({
    task: { taskKey: 't_big', localId: taskId, title: '超大档案 Delta 预算验证' },
    dossierContent: bigDossier,
    briefPath: `.agents/tasks/${taskId}.md`,
    linkedThreads: manyThreads,
    locale: 'zh-CN',
    refreshMode: 'delta',
  });
  assert.ok(Buffer.byteLength(deltaPrompt, 'utf8') <= MAX_DOSSIER_REFRESH_PROMPT_BYTES);
  assert.equal(deltaPrompt.includes('\uFFFD'), false);
  assert.equal(hasBalancedMarkdownFences(deltaPrompt), true);
  const top2 = truncateUtf8ToBytes(deltaPrompt, 2048);
  assert.ok(top2.includes(DOSSIER_DELTA_BEGIN_MARKER));
  assert.ok(top2.includes(DOSSIER_DELTA_END_MARKER));
  for (const td of bigTodos) {
    assert.ok(deltaPrompt.includes(td.todoId), `All 40 todoIds must survive skeletonization (${td.todoId})`);
  }
});

test('Phase 2.2: strict Delta JSON parser, security boundaries, no-op silent success, and dual-protocol fallback', async (t) => {
  // 1. Valid Delta JSON wrapped in ```json inside markers + outer fence unwrap
  const validPayload = {
    version: 1,
    summary: 'Updated todo & timeline',
    timelinePrepend: ['- [2026-12-18] Verified Delta JSON parser'],
    todoOps: [
      { op: 'insert', text: 'New delta todo item', checked: false },
      { op: 'update', todoId: '0123456789abcdef#0', checked: true, appendNote: 'Done in thr-010' },
    ],
    sectionUpdates: {
      solution: { mode: 'append', content: 'Added delta pipeline detail.\n```js\nconst ok = true;\n```' },
    },
    docsAdd: [
      { kind: 'doc', label: 'Delta Spec', target: 'docs/delta-spec.md' },
      { kind: 'url', label: 'Issue #97', target: 'https://github.com/agy-plugins/APT/issues/97' },
    ],
  };
  const wrappedInner = `${DOSSIER_DELTA_BEGIN_MARKER}\r\n\`\`\`json\r\n${JSON.stringify(validPayload)}\r\n\`\`\`\r\n${DOSSIER_DELTA_END_MARKER}`;
  const parsedInner = extractDossierRefreshOutput(wrappedInner, { expectedMode: 'delta' });
  assert.equal(parsedInner.ok, true);
  assert.equal(parsedInner.protocol, 'delta_v1');
  assert.equal(parsedInner.noOp, false);
  assert.equal(parsedInner.delta.todoOps.length, 2);
  assert.equal(parsedInner.delta.docsAdd.length, 2);

  const wrappedOuter = `\`\`\`json\n${DOSSIER_DELTA_BEGIN_MARKER}\n${JSON.stringify(validPayload)}\n${DOSSIER_DELTA_END_MARKER}\n\`\`\``;
  const parsedOuter = extractDossierRefreshOutput(wrappedOuter, { expectedMode: 'delta' });
  assert.equal(parsedOuter.ok, true);
  assert.equal(parsedOuter.protocol, 'delta_v1');

  // 2. Empty no-op Delta
  const noop1 = extractDossierRefreshOutput(wrapDeltaJson({ version: 1 }), { expectedMode: 'delta' });
  assert.equal(noop1.ok, true);
  assert.equal(noop1.protocol, 'delta_v1');
  assert.equal(noop1.noOp, true);

  const noop2 = extractDossierRefreshOutput(
    wrapDeltaJson({
      version: 1,
      summary: 'No substantive changes',
      timelinePrepend: [],
      todoOps: [],
      sectionUpdates: {},
      docsAdd: [],
    }),
    { expectedMode: 'delta' },
  );
  assert.equal(noop2.ok, true);
  assert.equal(noop2.noOp, true);

  // 3. Fail-Closed security rejections
  const invalidCases = [
    ['wrong version 2', { version: 2 }],
    ['string version', { version: '1' }],
    ['forbidden sectionUpdates.todos', { version: 1, sectionUpdates: { todos: { mode: 'replace', content: '- [ ] hack' } } }],
    ['forbidden sectionUpdates.timeline', { version: 1, sectionUpdates: { timeline: { mode: 'append', content: '- x' } } }],
    ['forbidden sectionUpdates.docs', { version: 1, sectionUpdates: { docs: { mode: 'append', content: '- x' } } }],
    ['forbidden sectionUpdates.full', { version: 1, sectionUpdates: { full: { mode: 'replace', content: '# x' } } }],
    ['unbalanced fence in sectionUpdates', { version: 1, sectionUpdates: { solution: { mode: 'append', content: '```js\nconst a = 1;' } } }],
    ['H2 heading injection in sectionUpdates', { version: 1, sectionUpdates: { background: { mode: 'append', content: '## 当前待办与路线图\n- [ ] inject' } } }],
    ['>32KB sectionUpdates', { version: 1, sectionUpdates: { solution: { mode: 'replace', content: 'a'.repeat(32 * 1024 + 1) } } }],
    ['docsAdd traversal ..', { version: 1, docsAdd: [{ kind: 'file', label: 'bad', target: '../etc/passwd' }] }],
    ['docsAdd UNC', { version: 1, docsAdd: [{ kind: 'file', label: 'bad', target: '\\\\server\\share\\secret.md' }] }],
    ['docsAdd Windows drive', { version: 1, docsAdd: [{ kind: 'file', label: 'bad', target: 'C:\\Windows\\win.ini' }] }],
    ['docsAdd http scheme', { version: 1, docsAdd: [{ kind: 'url', label: 'bad', target: 'http://example.com/a' }] }],
    ['docsAdd .git path', { version: 1, docsAdd: [{ kind: 'file', label: 'bad', target: '.git/config' }] }],
    ['docsAdd reserved device name', { version: 1, docsAdd: [{ kind: 'file', label: 'bad', target: 'docs/CON.md' }] }],
    ['>50 todoOps', { version: 1, todoOps: Array.from({ length: 51 }, (_, i) => ({ op: 'insert', text: `Item ${i}` })) }],
    ['blind todoIndex update without todoId', { version: 1, todoOps: [{ op: 'update', todoIndex: 0, checked: true }] }],
    ['blind delete todoIndex without todoId', { version: 1, todoOps: [{ op: 'delete', todoIndex: 0 }] }],
    ['unknown top-level key', { version: 1, unexpectedField: true }],
  ];
  for (const [label, badObj] of invalidCases) {
    const res = extractDossierRefreshOutput(wrapDeltaJson(badObj), { expectedMode: 'delta' });
    assert.equal(res.ok, false, `Case "${label}" must fail closed`);
    assert.equal(res.errorCode, 'invalid_dossier_delta', `Case "${label}" must return invalid_dossier_delta`);
  }

  // Prototype pollution raw JSON tests
  const protoTopRaw = `${DOSSIER_DELTA_BEGIN_MARKER}\n{"version":1,"__proto__":{"polluted":true}}\n${DOSSIER_DELTA_END_MARKER}`;
  assert.equal(extractDossierRefreshOutput(protoTopRaw, { expectedMode: 'delta' }).errorCode, 'invalid_dossier_delta');
  assert.equal(({}).polluted, undefined);

  const protoNestedRaw = `${DOSSIER_DELTA_BEGIN_MARKER}\n{"version":1,"todoOps":[{"op":"insert","text":"ok","constructor":{"prototype":{"polluted":true}}}]}\n${DOSSIER_DELTA_END_MARKER}`;
  assert.equal(extractDossierRefreshOutput(protoNestedRaw, { expectedMode: 'delta' }).errorCode, 'invalid_dossier_delta');

  // NUL byte
  const nulRaw = `${DOSSIER_DELTA_BEGIN_MARKER}\n{"version":1,"summary":"bad\0nul"}\n${DOSSIER_DELTA_END_MARKER}`;
  assert.equal(extractDossierRefreshOutput(nulRaw, { expectedMode: 'delta' }).errorCode, 'invalid_dossier_output');

  // 4. Dual-protocol fallback when delta run returns full APT_DOSSIER_BEGIN/END or markerless 5-section
  const fullMd = '# [tsk-001] Fallback Full\n\n## 背景与目标\nFull text\n\n## 解决方案\nSol\n\n## 处理经过（时间线）\n- [2026-12-18] ok\n\n## 当前待办与路线图\n- [ ] Todo\n\n## 关联文档与链接\n- _暂无_\n';
  const fullCompat = extractDossierRefreshOutput(
    `${DOSSIER_BEGIN_MARKER}\n${fullMd}${DOSSIER_END_MARKER}`,
    { expectedTaskLocalId: 'tsk-001', expectedMode: 'delta' },
  );
  assert.equal(fullCompat.ok, true);
  assert.equal(fullCompat.protocol, 'full_v1');
  assert.equal(fullCompat.fallbackParsed, false);

  const markerlessCompat = extractDossierRefreshOutput(fullMd, {
    expectedTaskLocalId: 'tsk-001',
    expectedMode: 'delta',
  });
  assert.equal(markerlessCompat.ok, true);
  assert.equal(markerlessCompat.protocol, 'full_v1');
  assert.equal(markerlessCompat.fallbackParsed, true);

  // 5. E2E no-op Delta silent completion advances lastSuccessfulRefreshAt with 0 disk writes
  const env = createTempEnv(t, 'pt-delta-noop-');
  const repoDir = join(env.tempRoot, 'repo-noop');
  initGitRepo(repoDir);
  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-noop';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(
    env.tempRoot,
    join(env.tempRoot, 'agentapi.log'),
  );
  const coordConv = 'conv-coord-noop';
  ls.conversations[coordConv] = { id: coordConv, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '主控' });
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'off', requireReview: false } });

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    title: 'NoOp 增量测试',
  });
  const taskId = created.task.localId;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordConv, taskId });
  await manageTaskTodos({ action: 'insert', workspacePath: repoDir, coordinatorId: coordConv, taskId, text: 'Existing todo' });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${taskId}.md`);
  const diskBefore = readFileSync(dossierPath, 'utf8');

  const runNoop = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId,
  });
  assert.equal(runNoop.backgroundRefresh.refreshProtocol, 'delta_v1');
  writeTranscriptLogs(env.appDataDir, runNoop.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T01:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T01:00:10Z',
      content: wrapDeltaJson({ version: 1, summary: 'Nothing new to update' }),
      tool_calls: [],
    },
  ]);
  ls.conversations[runNoop.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finNoop = await finalizeTaskDossierRefreshThread({ threadId: runNoop.backgroundRefresh.threadId });
  assert.equal(finNoop.status, 'ok');
  assert.equal(finNoop.backgroundRefresh.refreshProtocol, 'delta_v1');
  assert.ok(finNoop.backgroundRefresh.lastSuccessfulRefreshAt);
  assert.equal(readFileSync(dossierPath, 'utf8'), diskBefore);
});

test('Phase 2.3: Rebase-on-Latest zero-conflict matrix (A vs B, todo vs solution, detach_doc skip, & mild insert dedup)', async (t) => {
  const env = createTempEnv(t, 'pt-delta-rebase-');
  const repoDir = join(env.tempRoot, 'repo-rebase');
  initGitRepo(repoDir);
  mkdirSync(join(repoDir, 'docs'), { recursive: true });
  writeFileSync(join(repoDir, 'docs', 'DOC_D.md'), '# Doc D\n', 'utf8');
  writeFileSync(join(repoDir, 'docs', 'DOC_E.md'), '# Doc E\n', 'utf8');

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-rebase';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(
    env.tempRoot,
    join(env.tempRoot, 'agentapi.log'),
  );

  const coordId = 'conv-coord-rebase';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控 Rebase' });
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'off', requireReview: false } });

  const db = openStoreDb();
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Rebase-on-Latest 零冲突矩阵',
  });
  const taskId = created.task.localId;
  const taskKey = created.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId });

  const seedTodos = await manageTaskTodos({
    action: 'insert',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    items: [
      { text: 'Todo A (Coordinator owns)' },
      { text: 'Todo B (Background owns)' },
    ],
  });
  const todoAId = seedTodos.inserted[0].todoId;
  const todoBId = seedTodos.inserted[1].todoId;

  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    docKind: 'doc',
    target: 'docs/DOC_D.md',
    label: 'Doc D',
  });

  const dossierPath = join(repoDir, '.agents', 'tasks', `${taskId}.md`);

  // Matrix 1: During running Delta refresh:
  // - Coordinator updates Todo A (checked: true, appendNote)
  // - Coordinator detaches DOC_D
  // - Background Delta updates Todo B (checked: true), inserts Todo C + duplicate Todo A (mild dedup),
  //   prepends timeline, and tries docsAdd [DOC_D, DOC_E]
  const bg1 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  assert.equal(bg1.backgroundRefresh.refreshMode, 'delta');

  await manageTaskTodos({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    todoId: todoAId,
    checked: true,
    appendNote: 'Coordinator completed A mid-flight',
  });
  await manageTasks({
    action: 'detach_doc',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    target: 'docs/DOC_D.md',
  });
  const taskMid = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(taskMid.dossierWriteLedger.at(-1).kind, 'doc_detached');
  assert.equal(taskMid.dossierWriteLedger.at(-1).docTarget, 'docs/DOC_D.md');

  writeTranscriptLogs(env.appDataDir, bg1.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T02:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T02:00:10Z',
      content: wrapDeltaJson({
        version: 1,
        summary: 'Checked Todo B, added Todo C & Doc E',
        timelinePrepend: ['- [2026-12-18] 后台完成 Todo B 与文档 E 汇总'],
        todoOps: [
          { op: 'update', todoId: todoBId, checked: true },
          { op: 'insert', text: 'Todo A (Coordinator owns)' },
          { op: 'insert', text: 'Todo C (New from Delta)' },
        ],
        docsAdd: [
          { kind: 'doc', label: 'Doc D', target: 'docs/DOC_D.md' },
          { kind: 'doc', label: 'Doc E', target: 'docs/DOC_E.md' },
        ],
      }),
      tool_calls: [],
    },
  ]);
  ls.conversations[bg1.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';

  const fin1 = await finalizeTaskDossierRefreshThread({ threadId: bg1.backgroundRefresh.threadId });
  assert.equal(fin1.status, 'applied', 'Disjoint todo A vs todo B + detach_doc must merge with 0 conflicts');
  assert.equal(fin1.backgroundRefresh.rebasedOnLatest, true);
  assert.equal(fin1.backgroundRefresh.refreshProtocol, 'delta_v1');

  const md1 = readFileSync(dossierPath, 'utf8');
  assert.ok(md1.includes('- [x] Todo A (Coordinator owns)'), 'Coordinator Todo A completion must survive');
  assert.ok(md1.includes('Coordinator completed A mid-flight'), 'Coordinator Todo A note must survive');
  assert.ok(md1.includes('- [x] Todo B (Background owns)'), 'Background Todo B completion must apply');
  assert.ok(md1.includes('- [ ] Todo C (New from Delta)'), 'Background Todo C insert must apply');
  assert.equal(md1.match(/Todo A \(Coordinator owns\)/g)?.length, 1, 'Duplicate Todo A insert must be mildly deduped');
  assert.ok(md1.includes('后台完成 Todo B 与文档 E 汇总'));
  assert.ok(md1.includes('docs/DOC_E.md'));
  assert.equal(md1.match(/docs\/DOC_D\.md/g)?.length || 1, 1, 'Detached DOC_D must NOT be re-added by docsAdd');
  // Actually check docs section specifically does not re-add DOC_D twice:
  const docsSectionPart = md1.slice(md1.indexOf('## 关联文档与链接'));
  assert.equal(docsSectionPart.match(/docs\/DOC_D\.md/g)?.length || 1, 1);

  const taskAfter1 = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(taskAfter1.dossierWriteLedger.at(-1).kind, 'bg_refresh_apply');
  assert.equal(taskAfter1.dossierWriteLedger.at(-1).refreshProtocol, 'delta_v1');

  // Matrix 2: Coordinator edits Todo during Delta run while Delta updates `sectionUpdates.solution` -> 0 conflicts
  const bg2 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  const todosBefore2 = scanTaskDossierTodos(readFileSync(dossierPath, 'utf8')).todos;
  const todoCTarget = todosBefore2.find((td) => td.text.includes('Todo C'));
  await manageTaskTodos({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    todoId: todoCTarget.todoId,
    checked: true,
  });

  writeTranscriptLogs(env.appDataDir, bg2.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T02:05:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T02:05:10Z',
      content: wrapDeltaJson({
        version: 1,
        summary: 'Updated solution architecture',
        sectionUpdates: {
          solution: { mode: 'replace', content: '采用分区 + todoId 行级 Rebase-on-Latest 架构。' },
        },
      }),
      tool_calls: [],
    },
  ]);
  ls.conversations[bg2.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';

  const fin2 = await finalizeTaskDossierRefreshThread({ threadId: bg2.backgroundRefresh.threadId });
  assert.equal(fin2.status, 'applied', 'Concurrent todo update + Delta sectionUpdates.solution must merge cleanly');
  assert.equal(fin2.backgroundRefresh.rebasedOnLatest, true);
  const md2 = readFileSync(dossierPath, 'utf8');
  assert.ok(md2.includes('- [x] Todo C (New from Delta)'));
  assert.ok(md2.includes('采用分区 + todoId 行级 Rebase-on-Latest 架构。'));
});

test('Phase 2.4: true conflicts, ABA #occurrence drift interception, external_manual, requireReview Rebase, & archive heal', async (t) => {
  const env = createTempEnv(t, 'pt-delta-conflicts-');
  const repoDir = join(env.tempRoot, 'repo-conflicts');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-conflicts';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(
    env.tempRoot,
    join(env.tempRoot, 'agentapi.log'),
  );

  const coordId = 'conv-coord-conf';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控冲突' });
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'off', requireReview: false } });

  const db = openStoreDb();
  const scopeKey = normalizeKey(repoDir);
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Delta 真冲突与 ABA 防护测试',
  });
  const taskId = created.task.localId;
  const taskKey = created.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${taskId}.md`);

  // Seed: Parent 1 -> Shared child (#0), Parent 2 -> Shared child (#1), plus Standalone Todo A
  const insParents = await manageTaskTodos({
    action: 'insert',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    items: [
      { text: 'Parent 1' },
      { text: 'Parent 2' },
      { text: 'Standalone Todo A' },
    ],
  });
  const parent1Id = insParents.inserted[0].todoId;
  const parent2Id = insParents.inserted[1].todoId;
  const todoAId = insParents.inserted[2].todoId;

  const insChild1 = await manageTaskTodos({
    action: 'insert',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    parentTodoId: parent1Id,
    text: 'Shared child task',
  });
  const insChild2 = await manageTaskTodos({
    action: 'insert',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    parentTodoId: parent2Id,
    text: 'Shared child task',
  });
  const child1Id = insChild1.inserted[0].todoId;
  const child2Id = insChild2.inserted[0].todoId;
  assert.ok(child1Id.endsWith('#0'));
  assert.ok(child2Id.endsWith('#1'));
  assert.equal(child1Id.split('#')[0], child2Id.split('#')[0]);

  // 1. Same Todo A overlap -> conflictDetail.kind === 'todo_overlap', disk preserved
  const bgTodoOverlap = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  await manageTaskTodos({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    todoId: todoAId,
    text: 'Standalone Todo A (Coordinator updated)',
  });
  const diskAfterCoordTodoA = readFileSync(dossierPath, 'utf8');

  writeTranscriptLogs(env.appDataDir, bgTodoOverlap.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T03:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T03:00:10Z',
      content: wrapDeltaJson({
        version: 1,
        summary: 'Background tries to rename Todo A',
        todoOps: [{ op: 'update', todoId: todoAId, text: 'Standalone Todo A (AI overwrite)' }],
      }),
      tool_calls: [],
    },
  ]);
  ls.conversations[bgTodoOverlap.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';

  const finOverlap = await finalizeTaskDossierRefreshThread({
    threadId: bgTodoOverlap.backgroundRefresh.threadId,
  });
  assert.equal(finOverlap.status, 'conflict');
  assert.equal(finOverlap.backgroundRefresh.conflictSource, 'todo_edit');
  assert.equal(finOverlap.backgroundRefresh.conflictDetail?.kind, 'todo_overlap');
  assert.ok(finOverlap.backgroundRefresh.conflictDetail?.todoIds.includes(todoAId));
  assert.equal(readFileSync(dossierPath, 'utf8'), diskAfterCoordTodoA);

  await executeTaskDossierAction({
    action: 'dismiss_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });

  // 2. ABA #occurrence drift protection:
  // Coordinator cascade-deletes Parent 1 -> Parent 2's child shifts from hashX#1 to hashX#0!
  // Both old hashX#1 AND hashX#0 MUST be blocked by dirtyLineHashPrefixes, NEVER touching Parent 2's child!
  const bgAba = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  await manageTaskTodos({
    action: 'delete',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    todoId: parent1Id,
    cascade: true,
  });
  const diskAfterCascade = readFileSync(dossierPath, 'utf8');
  assert.equal(diskAfterCascade.includes('Parent 1'), false);
  assert.ok(diskAfterCascade.includes('- [ ] Shared child task'));
  const shiftedTodos = scanTaskDossierTodos(diskAfterCascade).todos;
  const shiftedChild2 = shiftedTodos.find((td) => td.text === 'Shared child task');
  assert.equal(shiftedChild2.todoId, child1Id, 'Parent 2 child shifted occurrence to #0');

  // 2a. Pure unit check for BOTH old hashX#1 and shifted hashX#0 against the real ledger
  const taskWithCascadeLedger = queryTasksByKeys(db, [taskKey])[taskKey];
  const fakeChainForAba = {
    kind: 'blocked',
    conflictSource: 'todo_edit',
    chainEntries: [taskWithCascadeLedger.dossierWriteLedger.at(-1)],
  };
  const abaAttemptOldOcc = applyDossierDeltaToMarkdown({
    currentContent: diskAfterCascade,
    delta: {
      version: 1,
      summary: 'Toggle old occ #1',
      timelinePrepend: [],
      todoOps: [{ op: 'update', todoId: child2Id, checked: true }],
      sectionUpdates: {},
      docsAdd: [],
    },
    chainEval: fakeChainForAba,
  });
  assert.equal(abaAttemptOldOcc.ok, false);
  assert.equal(abaAttemptOldOcc.conflictDetail.kind, 'todo_overlap');

  const abaAttemptShiftedOcc = applyDossierDeltaToMarkdown({
    currentContent: diskAfterCascade,
    delta: {
      version: 1,
      summary: 'Toggle deleted #0 that shifted onto Parent 2 child',
      timelinePrepend: [],
      todoOps: [{ op: 'update', todoId: child1Id, checked: true }],
      sectionUpdates: {},
      docsAdd: [],
    },
    chainEval: fakeChainForAba,
  });
  assert.equal(abaAttemptShiftedOcc.ok, false);
  assert.equal(abaAttemptShiftedOcc.conflictDetail.kind, 'todo_overlap');

  // 2b. Full finalize check for ABA #0 drift -> must enter conflict & leave Parent 2's child unchecked!
  writeTranscriptLogs(env.appDataDir, bgAba.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T03:05:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T03:05:10Z',
      content: wrapDeltaJson({
        version: 1,
        summary: 'Delta targets hashX#0 after Parent 1 cascade delete',
        todoOps: [{ op: 'update', todoId: child1Id, checked: true }],
      }),
      tool_calls: [],
    },
  ]);
  ls.conversations[bgAba.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finAba = await finalizeTaskDossierRefreshThread({
    threadId: bgAba.backgroundRefresh.threadId,
  });
  assert.equal(finAba.status, 'conflict');
  assert.equal(finAba.backgroundRefresh.conflictDetail?.kind, 'todo_overlap');
  assert.equal(readFileSync(dossierPath, 'utf8'), diskAfterCascade, 'Parent 2 child MUST stay unchecked');

  await executeTaskDossierAction({
    action: 'dismiss_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });

  // 3. Same-section overlap (`solution` edited by Coordinator & Delta) -> section_overlap
  const bgSec = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    section: 'solution',
    mode: 'replace',
    content: 'Coordinator finalized solution v2.',
  });
  const diskAfterSol = readFileSync(dossierPath, 'utf8');
  writeTranscriptLogs(env.appDataDir, bgSec.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T03:10:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T03:10:10Z',
      content: wrapDeltaJson({
        version: 1,
        summary: 'Delta also edits solution',
        sectionUpdates: { solution: { mode: 'replace', content: 'AI alternative solution.' } },
      }),
      tool_calls: [],
    },
  ]);
  ls.conversations[bgSec.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finSec = await finalizeTaskDossierRefreshThread({
    threadId: bgSec.backgroundRefresh.threadId,
  });
  assert.equal(finSec.status, 'conflict');
  assert.equal(finSec.backgroundRefresh.conflictSource, 'coordinator_update');
  assert.equal(finSec.backgroundRefresh.conflictDetail?.kind, 'section_overlap');
  assert.deepEqual(finSec.backgroundRefresh.conflictDetail?.sections, ['solution']);
  assert.equal(readFileSync(dossierPath, 'utf8'), diskAfterSol);

  await executeTaskDossierAction({
    action: 'dismiss_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });

  // 4. External manual edit (broken chain) -> Fail-Closed external_manual
  const bgExt = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  const manualMd = `${readFileSync(dossierPath, 'utf8')}\nExternal manual edit note.\n`;
  writeFileSync(dossierPath, manualMd, 'utf8');
  writeTranscriptLogs(env.appDataDir, bgExt.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T03:15:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T03:15:10Z',
      content: wrapDeltaJson({
        version: 1,
        summary: 'Delta should not overwrite manual edit',
        timelinePrepend: ['- [2026-12-18] Delta entry'],
      }),
      tool_calls: [],
    },
  ]);
  ls.conversations[bgExt.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finExt = await finalizeTaskDossierRefreshThread({
    threadId: bgExt.backgroundRefresh.threadId,
  });
  assert.equal(finExt.status, 'conflict');
  assert.equal(finExt.backgroundRefresh.conflictSource, 'external_manual');
  assert.equal(finExt.backgroundRefresh.conflictDetail?.kind, 'external_manual');
  assert.equal(readFileSync(dossierPath, 'utf8'), manualMd);

  // Test healTaskLastDossierRefreshFromArchivedThread on conflict with missing draft file
  const extTaskRow = queryTasksByKeys(db, [taskKey])[taskKey];
  const extDraftPath = resolveTaskDossierDraftPath({
    stateDir: env.stateDir,
    scopeKey,
    task: extTaskRow,
    candidateSha256: finExt.backgroundRefresh.candidateSha256,
  }).absPath;
  assert.equal(existsSync(extDraftPath), true);
  rmSync(extDraftPath, { force: true });
  db.prepare(
    `UPDATE tasks SET extra_json = json_set(extra_json, '$.lastDossierRefresh.status', 'running') WHERE task_key = ?`,
  ).run(taskKey);
  const probeHealConflict = await probeTaskDossierRefreshThread(bgExt.backgroundRefresh.threadId);
  assert.equal(probeHealConflict.healed, true);
  assert.equal(existsSync(extDraftPath), true, 'Heal must restore missing delta conflict draft');

  await executeTaskDossierAction({
    action: 'dismiss_background_refresh',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });

  // 5. requireReview = true + non-conflicting concurrent todo -> pending_review with staleBase=false & 200 apply_pending_review + heal check
  // First align ledger cleanly by updating via MCP
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    section: 'background',
    mode: 'replace',
    content: 'Clean aligned baseline for requireReview test.',
  });
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'off', requireReview: true } });

  const bgRev = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  // Concurrent todo edit on Parent 2 while background Delta modifies Standalone Todo A
  const curTodosRev = scanTaskDossierTodos(readFileSync(dossierPath, 'utf8')).todos;
  const curParent2 = curTodosRev.find((td) => td.text === 'Parent 2');
  const curTodoA = curTodosRev.find((td) => td.text.includes('Standalone Todo A'));
  await manageTaskTodos({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    todoId: curParent2.todoId,
    checked: true,
  });
  const shaAfterCoordRev = computeDossierContentSha256(readFileSync(dossierPath, 'utf8'));

  writeTranscriptLogs(env.appDataDir, bgRev.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-18T03:20:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T03:20:10Z',
      content: wrapDeltaJson({
        version: 1,
        summary: 'Delta checked Todo A for review',
        todoOps: [{ op: 'update', todoId: curTodoA.todoId, checked: true }],
      }),
      tool_calls: [],
    },
  ]);
  ls.conversations[bgRev.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finRev = await finalizeTaskDossierRefreshThread({
    threadId: bgRev.backgroundRefresh.threadId,
  });
  assert.equal(finRev.status, 'pending_review');
  assert.equal(finRev.backgroundRefresh.rebasedOnLatest, true);
  assert.equal(finRev.backgroundRefresh.baseSha256, shaAfterCoordRev);

  const viewRev = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });
  assert.equal(viewRev.pendingReview.status, 'pending_review');
  assert.equal(viewRev.pendingReview.staleBase, false);
  assert.equal(viewRev.pendingReview.conflictSource, '');
  assert.ok(viewRev.pendingReview.candidateContent.includes('- [x] Parent 2'));
  assert.ok(viewRev.pendingReview.candidateContent.includes('- [x] Standalone Todo A'));

  // Test healTaskLastDossierRefreshFromArchivedThread when pending_review draft was lost
  const revDraftPath = resolveTaskDossierDraftPath({
    stateDir: env.stateDir,
    scopeKey,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    candidateSha256: viewRev.pendingReview.candidateSha256,
  }).absPath;
  rmSync(revDraftPath, { force: true });
  db.prepare(
    `UPDATE tasks SET extra_json = json_set(extra_json, '$.lastDossierRefresh.status', 'running') WHERE task_key = ?`,
  ).run(taskKey);
  const healedOk = healTaskLastDossierRefreshFromArchivedThread({
    db,
    scopeKey,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    archivedSideThread: queryThreadById(db, bgRev.backgroundRefresh.threadId),
    baseDir: repoDir,
    effCfg: { mode: 'off', requireReview: true },
    extractSideThreadRawOutput: (th) => {
      const logP = join(env.appDataDir, 'brain', th.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
      const lines = readFileSync(logP, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      return { rawText: lines.at(-1).content };
    },
  });
  assert.equal(healedOk, true);
  assert.equal(existsSync(revDraftPath), true, 'healTaskLastDossierRefreshFromArchivedThread must regenerate delta pending_review draft');

  const appliedRev = await executeTaskDossierAction({
    action: 'apply_pending_review',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    expectedCurrentSha256: shaAfterCoordRev,
    expectedCandidateSha256: viewRev.pendingReview.candidateSha256,
  });
  assert.equal(appliedRev.ok, true);
  const finalDiskMd = readFileSync(dossierPath, 'utf8');
  assert.ok(finalDiskMd.includes('- [x] Parent 2'));
  assert.ok(finalDiskMd.includes('- [x] Standalone Todo A'));
});
