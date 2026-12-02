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
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, openStoreDb, runInWriteTransaction } from '../lib/db.mjs';
import { normalizeKey } from '../lib/store.mjs';
import {
  computeDossierContentSha256,
  DOSSIER_BEGIN_MARKER,
  DOSSIER_END_MARKER,
} from '../lib/tasks.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');

function createTempEnv(t, prefix = 'pt-sidecar-bg-dossier-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  t.after(() => {
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeMockAgentApi(tempRoot, captureLog) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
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

function writeSlowMockCodexCli(tempRoot, logFile) {
  const jsFile = join(tempRoot, 'mock-codex-slow.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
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
for await (const chunk of process.stdin) promptText += chunk;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, len: promptText.length }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '019cf777-1111-7222-8333-1234567890ab' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.started', item: { id: 'it1', type: 'command_execution', command: 'scan repo', status: 'in_progress' } }) + '\\n');
setTimeout(() => process.exit(0), 20000);
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-codex-slow.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-codex-slow.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  chmodSync(shFile, 0o755);
  return shFile;
}

function startMockLs(t) {
  let seq = 0;
  const conversations = {
    'conv-coord-a': {
      id: 'conv-coord-a',
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T01:00:00Z' },
      annotations: {},
    },
    'conv-thr-1': {
      id: 'conv-thr-1',
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T01:00:00Z' },
      annotations: {},
    },
  };
  const cancelCalls = [];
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
        const cid = `conv-side-${seq}`;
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
        if (conversations[cid]) conversations[cid].state.runState = 'RUN_STATE_RUNNING';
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
        if (conversations[cid]) conversations[cid].state.runState = 'RUN_STATE_IDLE';
        res.end(JSON.stringify({ canceled: true }));
        return;
      }
      if (
        path.endsWith('/UpdateConversation') ||
        path.endsWith('/GetSelectableModels') ||
        path.endsWith('/GetModelConfig')
      ) {
        res.end(JSON.stringify({ models: [], defaultModel: null, ok: true }));
        return;
      }
      if (path.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      if (path.endsWith('/GetCascadeModelConfigData')) {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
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
      });
    });
  });
}

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress, extraEnv = {}, cwd = REPO_ROOT } = {},
) {
  const sdkStub = join(tempRoot, 'sdk-http-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) {
    this.body = body;
    this.init = init;
  }
}
export class SidecarApp {
  constructor() {
    this.pages = [];
    this.routes = [];
    globalThis.__PT_PAGES = this.pages;
    globalThis.__PT_ROUTES = this.routes;
  }
  page(path, handler) {
    this.pages.push({ path, handler });
  }
  api(path, handler, method) {
    this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() });
  }
  run() {}
  start() {}
}
`,
    'utf8',
  );

  const loader = join(tempRoot, 'sdk-http-loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driver = join(tempRoot, 'sidecar-http-driver.mjs');
  writeFileSync(
    driver,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);

const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const samePathRoutes = routes.filter((r) => r.path === u.pathname);
  if (samePathRoutes.length === 0) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 404, error: 'Not Found' }));
    return;
  }
  const route = samePathRoutes.find((r) => r.method === method);
  if (!route) {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
  const out = await route.handler(data);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('READY ' + addr.port + '\\n');
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.stdin.resume();
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driver], {
    cwd,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-sidecar-bg-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
        ...extraEnv,
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.stdin.end();
      child.kill();
    } catch {
      // ignore
    }
  });

  const port = await new Promise((resolveFn, rejectFn) => {
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      rejectFn(new Error(`Sidecar timeout: stdout=${outBuf} stderr=${errBuf}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      const m = outBuf.match(/READY\s+(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveFn(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectFn(new Error(`Sidecar exited early (${code}): ${errBuf}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    async request(path, { method = 'GET', body = undefined } = {}) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) };
    },
  };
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
}

test('Sidecar HTTP E2E: refresh_background lifecycle, targeted GET probe, conflict apply, dual-engine cancel, dismiss, and fail-closed guards', async (t) => {
  const env = createTempEnv(t);
  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);

  const ls = await startMockLs(t);
  const agentApiLog = join(env.tempRoot, 'agentapi.jsonl');
  const codexLog = join(env.tempRoot, 'codex-slow.jsonl');
  const mockAgentApiExe = writeMockAgentApi(env.tempRoot, agentApiLog);
  const mockCodexSlowExe = writeSlowMockCodexCli(env.tempRoot, codexLog);

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;

  const scopeA = normalizeKey(repoA);
  const scopeB = normalizeKey(repoB);

  try {
    const db = openStoreDb(env.stateDir);
    runInWriteTransaction(db, (txDb) => {
      txDb
        .prepare(
          'INSERT INTO coordinators (scope_key, conversation_id, project_id, workspace_path, repo_root, extra_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          scopeA,
          'conv-coord-a',
          'proj-a',
          repoA,
          repoA,
          JSON.stringify({ retiredCoordinatorIds: ['conv-coord-a-retired'] }),
        );
      txDb
        .prepare('INSERT INTO retired_coordinators (scope_key, retired_conv_id, target_coordinator_id) VALUES (?, ?, ?)')
        .run(scopeA, 'conv-coord-a-retired', 'conv-coord-a');
      txDb
        .prepare(
          'INSERT INTO coordinators (scope_key, conversation_id, project_id, workspace_path, repo_root) VALUES (?, ?, ?, ?, ?)',
        )
        .run(scopeB, 'conv-coord-b', 'proj-b', repoB, repoB);

      txDb
        .prepare(
          `INSERT INTO tasks (task_key, local_id, project_seq, workspace_key, project_id, coordinator_id, title, status, issue_ref, summary, created_at, updated_at, status_updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'pt-bg0001-tsk-001',
          'tsk-001',
          1,
          scopeA,
          'proj-a',
          'conv-coord-a',
          '实现 #52 后台异步汇总',
          'active',
          '#52',
          'Sidecar API verification',
          '2026-12-01T00:00:00.000Z',
          '2026-12-02T01:00:00.000Z',
          '2026-12-01T00:00:00.000Z',
        );

      txDb
        .prepare(
          `INSERT INTO threads (thread_id, local_id, display_id, project_seq, workspace_key, workspace_path, repo_root, project_id, coordinator_id, conversation_id, engine, thread_type, title, archived, created_at, updated_at, last_summary)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'pt-bg0001-thr-001',
          'thr-001',
          'thr-001',
          1,
          scopeA,
          repoA,
          repoA,
          'proj-a',
          'conv-coord-a',
          'conv-thr-1',
          'antigravity',
          'worktree',
          'Worker Implementation',
          0,
          '2026-12-01T08:00:00.000Z',
          '2026-12-02T01:00:00.000Z',
          'Initial API structure ready',
        );
      txDb
        .prepare(
          'INSERT INTO task_thread_links (thread_id, task_key, scope_key, sort_order, linked_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('pt-bg0001-thr-001', 'pt-bg0001-tsk-001', scopeA, 0, '2026-12-01T08:00:00.000Z');
    });
  } finally {
    closeStoreDb(env.stateDir);
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
  }

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    extraEnv: {
      ANTIGRAVITY_AGENTAPI_EXE: mockAgentApiExe,
    },
  });

  // Configure slow mock Codex via settings_save
  const saveCfgRes = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: { codex: { binaryPath: mockCodexSlowExe } },
  });
  assert.equal(saveCfgRes.json.ok, true);

  // POST-only enforcement
  const badGet = await sidecar.request(
    `/api/task_dossier_action?action=refresh_background&taskId=tsk-001&workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(badGet.status, 405);

  // Initialize dossier via existing action & inspect baseline GET /api/task_dossier
  const initRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'init', workspacePath: repoA, coordinatorId: 'conv-coord-a', taskId: 'tsk-001' },
  });
  assert.equal(initRes.json.ok, true);
  assert.ok(/^[a-f0-9]{64}$/.test(initRes.json.dossier.contentSha256));

  const baseGet = await sidecar.request(
    `/api/task_dossier?taskId=tsk-001&workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(baseGet.json.ok, true);
  assert.equal(baseGet.json.backgroundRefresh, null);
  assert.equal(baseGet.json.dossier.contentSha256, initRes.json.dossier.contentSha256);

  // 1. Trigger refresh_background (antigravity) + verify dedup + live activeTool
  const startBg = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      engine: 'antigravity',
      message: 'Consolidate latest tests',
    },
  });
  assert.equal(startBg.json.ok, true);
  assert.equal(startBg.json.action, 'refresh_background');
  assert.equal(startBg.json.deduplicated, false);
  assert.equal(startBg.json.backgroundRefresh.status, 'running');
  assert.equal(startBg.json.refresh.threadId, startBg.json.backgroundRefresh.threadId);
  const bgConvId1 = startBg.json.backgroundRefresh.conversationId;

  const dedupBg = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
    },
  });
  assert.equal(dedupBg.json.ok, true);
  assert.equal(dedupBg.json.deduplicated, true);
  assert.equal(dedupBg.json.backgroundRefresh.threadId, startBg.json.backgroundRefresh.threadId);

  // Dismiss while running must fail 409
  const dismissWhileRunning = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'dismiss_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
    },
  });
  assert.equal(dismissWhileRunning.json.ok, false);
  assert.equal(dismissWhileRunning.json.statusCode, 409);
  assert.equal(dismissWhileRunning.json.errorCode, 'refresh_running');

  // Write live in-progress tool steps into transcript and verify GET /api/task_dossier surfaces activeTool & toolStepCount
  writeTranscriptLogs(env.appDataDir, bgConvId1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: 'prompt' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-02T01:00:02Z',
      tool_calls: [
        { name: 'read_file', arguments: { Path: '/repo/README.md', StartLine: 1, EndLine: 20 } },
        { name: 'grep_search', arguments: { query: 'backgroundRefresh' } },
      ],
    },
  ]);
  const runningGet = await sidecar.request(
    `/api/task_dossier?taskId=tsk-001&workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(runningGet.json.backgroundRefresh.status, 'running');
  assert.ok(runningGet.json.backgroundRefresh.toolStepCount >= 2);
  assert.ok(runningGet.json.backgroundRefresh.activeTool);
  assert.equal(runningGet.json.counts.total, 1, 'linked thread count must exclude side thread');

  // Transition LS conv to IDLE + full >5KB dossier output -> single GET probe auto-finalizes!
  const appliedMd = [
    '# [tsk-001] 实现 #52 后台异步汇总',
    '',
    '## 背景与目标',
    '完成方案 A1 Sidecar HTTP E2E 验证。',
    '',
    '## 解决方案',
    '后端双引擎完整末轮提取：' + '高质量异步整理段落。'.repeat(240),
    '',
    '## 处理经过（时间线）',
    '- [2026-12-02 21:05] `thr-001` 完成 Sidecar HTTP 联调',
    '',
    '## 当前待办与路线图',
    '- [x] 实现后台汇总',
    '- [x] 验证单线程探针落盘',
    '- [ ] 合并提交',
    '',
    '## 关联文档与链接',
    '- (暂无)',
    '',
  ].join('\n');
  const fullAssistantOut = `完成整理：\n${DOSSIER_BEGIN_MARKER}\n${appliedMd}${DOSSIER_END_MARKER}`;
  writeTranscriptLogs(
    env.appDataDir,
    bgConvId1,
    [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: 'prompt' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:02Z', tool_calls: [{ name: 'read_file' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:15Z', content: fullAssistantOut.slice(0, 500), tool_calls: [], truncated_fields: ['content'] },
    ],
    [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: 'prompt' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:02Z', tool_calls: [{ name: 'read_file' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:15Z', content: fullAssistantOut, tool_calls: [] },
    ],
  );
  ls.conversations[bgConvId1].state.runState = 'RUN_STATE_IDLE';

  const autoSettledGet = await sidecar.request(
    `/api/task_dossier?taskId=tsk-001&workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(autoSettledGet.json.backgroundRefresh.status, 'applied');
  assert.equal(autoSettledGet.json.dossier.content, appliedMd);
  assert.equal(autoSettledGet.json.dossier.contentSha256, computeDossierContentSha256(appliedMd));
  assert.equal(autoSettledGet.json.dossier.roadmapSummary?.done, 2);
  assert.equal(autoSettledGet.json.dossier.roadmapSummary?.total, 3);
  assert.equal(autoSettledGet.json.task.roadmapSummary?.done, 2);

  // Verify /api/state has zero pollution from side thread (not in threads, archivedCount=0)
  const stateRes = await sidecar.request(
    `/api/state?workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(
    stateRes.json.threads.some((th) => th.threadId === startBg.json.backgroundRefresh.threadId),
    false,
  );
  assert.equal(stateRes.json.archivedCount, 0);
  assert.equal(stateRes.json.archivedDigest?.count || 0, 0);

  // Dismiss clears terminal state cleanly without modifying disk dossier
  const dismissRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'dismiss_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
    },
  });
  assert.equal(dismissRes.json.ok, true);
  assert.equal(dismissRes.json.backgroundRefresh, null);
  assert.equal(dismissRes.json.dossier.contentSha256, autoSettledGet.json.dossier.contentSha256);

  const afterDismissGet = await sidecar.request(
    `/api/task_dossier?taskId=tsk-001&workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(afterDismissGet.json.backgroundRefresh, null);

  // 2. Optimistic conflict + apply_background_refresh E2E
  const run2 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      engine: 'antigravity',
    },
  });
  const bgConvId2 = run2.json.backgroundRefresh.conversationId;
  const dossierDiskPath = join(repoA, '.agents', 'tasks', 'tsk-001.md');
  const manualEdit1 = '# [tsk-001] Manual Edit 1\n\n## 背景与目标\n冲突前人工改动 1。\n';
  writeFileSync(dossierDiskPath, manualEdit1, 'utf8');
  const manualSha1 = computeDossierContentSha256(manualEdit1);

  const candidate2 = '# [tsk-001] Candidate 2\n\n## 背景与目标\n候选覆盖内容 2。\n\n## 当前待办与路线图\n- [x] 覆盖生效\n';
  writeTranscriptLogs(env.appDataDir, bgConvId2, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T02:00:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T02:00:05Z', content: `${DOSSIER_BEGIN_MARKER}\n${candidate2}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[bgConvId2].state.runState = 'RUN_STATE_IDLE';

  const conflictGet = await sidecar.request(
    `/api/task_dossier?taskId=tsk-001&workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(conflictGet.json.backgroundRefresh.status, 'conflict');
  assert.equal(conflictGet.json.backgroundRefresh.hasCandidate, true);
  assert.equal(conflictGet.json.backgroundRefresh.currentSha256, manualSha1);

  const rejectFalseOverwrite = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      forceOverwrite: false,
    },
  });
  assert.equal(rejectFalseOverwrite.json.ok, false);
  assert.equal(rejectFalseOverwrite.json.statusCode, 400);

  // Edit again before applying -> expectedCurrentSha256=manualSha1 returns 409 dossier_conflict with backgroundRefresh
  const manualEdit2 = '# [tsk-001] Manual Edit 2\n\n## 背景与目标\n再次变更盘面。\n';
  writeFileSync(dossierDiskPath, manualEdit2, 'utf8');
  const manualSha2 = computeDossierContentSha256(manualEdit2);

  const applyStale = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      forceOverwrite: true,
      expectedCurrentSha256: manualSha1,
    },
  });
  assert.equal(applyStale.json.ok, false);
  assert.equal(applyStale.json.statusCode, 409);
  assert.equal(applyStale.json.errorCode, 'dossier_conflict');
  assert.equal(applyStale.json.backgroundRefresh.currentSha256, manualSha2);
  assert.ok(applyStale.json.dossier, '[P0-1] 409 response must carry latest dossier');
  assert.equal(applyStale.json.dossier.contentSha256, manualSha2);
  assert.equal(applyStale.json.dossier.content, manualEdit2);
  assert.ok(applyStale.json.task, '[P0-1] 409 response must carry latest task');
  assert.equal(applyStale.json.task.localId, 'tsk-001');

  const applyFresh = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      forceOverwrite: true,
      expectedCurrentSha256: manualSha2,
    },
  });
  assert.equal(applyFresh.json.ok, true);
  assert.equal(applyFresh.json.backgroundRefresh.status, 'applied');
  assert.equal(readFileSync(dossierDiskPath, 'utf8'), candidate2);

  // 3. Cancel E2E for BOTH Antigravity and Codex
  const agyToCancel = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      engine: 'antigravity',
    },
  });
  const canceledAgyRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'cancel_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
    },
  });
  assert.equal(canceledAgyRes.json.ok, true);
  assert.equal(canceledAgyRes.json.backgroundRefresh.status, 'canceled');
  assert.ok(ls.cancelCalls.includes(agyToCancel.json.backgroundRefresh.conversationId));

  const codexToCancel = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      engine: 'codex',
    },
  });
  assert.equal(codexToCancel.json.ok, true);
  assert.equal(codexToCancel.json.backgroundRefresh.engine, 'codex');

  const canceledCodexRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'cancel_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      threadId: codexToCancel.json.backgroundRefresh.threadId,
    },
  });
  assert.equal(canceledCodexRes.json.ok, true);
  assert.equal(canceledCodexRes.json.backgroundRefresh.status, 'canceled');

  // Verify zero coordinator notifications occurred up to this point!
  assert.equal(existsSync(agentApiLog), false);

  // 4. Preserve refresh_by_coordinator fallback + fail-closed cross-project/worker/retired checks
  const coordFallback = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_by_coordinator',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      message: 'Fallback check',
    },
  });
  assert.equal(coordFallback.json.ok, true);
  assert.equal(existsSync(agentApiLog), true);

  const crossProj = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoB,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
    },
  });
  assert.equal(crossProj.json.ok, false);
  assert.equal(crossProj.json.statusCode, 403);

  const workerReject = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-thr-1',
      taskId: 'tsk-001',
    },
  });
  assert.equal(workerReject.json.ok, false);
  assert.equal(workerReject.json.statusCode, 403);

  const retiredReject = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'cancel_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a-retired',
      taskId: 'tsk-001',
    },
  });
  assert.equal(retiredReject.json.ok, false);
  assert.equal(retiredReject.json.statusCode, 403);

  const finalState = await sidecar.request(`/api/state?workspacePath=${encodeURIComponent(repoA)}`);
  assert.equal(finalState.json.archivedCount, 0);

  // [P1-2 & P1-3] Sidecar E2E: reject task_link_thread for side thread + LS 404 missing recovery on GET & Cancel
  const rLsMissing = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      engine: 'antigravity',
    },
  });
  const missingTid1 = rLsMissing.json.backgroundRefresh.threadId;
  const missingCid1 = rLsMissing.json.backgroundRefresh.conversationId;

  const linkInternalRejected = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_link_thread',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      threadIds: [missingTid1],
    },
  });
  assert.equal(linkInternalRejected.json.ok, false);
  assert.equal(linkInternalRejected.json.statusCode, 400);
  assert.equal(linkInternalRejected.json.errorCode, 'invalid_request');

  delete ls.conversations[missingCid1];
  const probe404Get = await sidecar.request(
    `/api/task_dossier?taskId=tsk-001&workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(probe404Get.json.backgroundRefresh.status, 'failed');
  assert.equal(probe404Get.json.backgroundRefresh.errorCode, 'conversation_not_found');

  const rLsMissingCancel = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      engine: 'antigravity',
    },
  });
  delete ls.conversations[rLsMissingCancel.json.backgroundRefresh.conversationId];
  const cancel404Http = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'cancel_background_refresh',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
    },
  });
  assert.equal(cancel404Http.json.ok, true);
  assert.equal(cancel404Http.json.backgroundRefresh.status, 'canceled');
});
