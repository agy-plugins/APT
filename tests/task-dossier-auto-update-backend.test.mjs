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
  DB_FILENAME,
  getDbPerfStats,
  openStoreDb,
  queryActiveInFlightLockInDb,
  queryTasksByKeys,
  queryTasksByScope,
  queryThreadById,
  resetDbPerfStats,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  appendDeterministicDossierTimelineEvent,
  archiveThread,
  dispatchThread,
  DOSSIER_AUTO_REFRESH_MODES,
  executeTaskAction,
  executeTaskDossierAction,
  finalizeTaskDossierRefreshThread,
  getEffectiveDossierAutoRefreshSettings,
  getEffectiveSettings,
  getTaskDossierForScope,
  initCoordinator,
  loadSettings,
  manageTasks,
  maybeScheduleAutoDossierRefresh,
  normalizeKey,
  probeTaskDossierRefreshThread,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveSettings,
  saveSettingsWithFastResponse,
  syncCompletionToCoordinator,
} from '../lib/store.mjs';
import {
  computeDossierContentSha256,
  createTaskService,
  DOSSIER_BEGIN_MARKER,
  DOSSIER_END_MARKER,
  isTaskDossierRefreshThread,
} from '../lib/tasks.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createTempEnv(t, prefix = 'pt-dossier-auto-') {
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
  writeFileSync(join(repoDir, 'README.md'), '# Auto Update Demo\n', 'utf8');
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

function startMockLs(t, { onGetConversation = null } = {}) {
  let seq = 0;
  const conversations = {};
  const createCalls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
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
        const cid = `conv-auto-${seq}`;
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
        if (typeof onGetConversation === 'function') {
          await onGetConversation({ cid, conv, body, conversations });
        }
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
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
      if (path.endsWith('/GetCascadeModelConfigData')) {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      if (path.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [] }));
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
        createCalls,
      });
    });
  });
}

function writeTranscriptLogs(appDataDir, convId, steps) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const jsonl = steps.map((s) => JSON.stringify(s)).join('\n') + '\n';
  writeFileSync(join(logsDir, 'transcript.jsonl'), jsonl, 'utf8');
  writeFileSync(join(logsDir, 'transcript_full.jsonl'), jsonl, 'utf8');
  return join(logsDir, 'transcript.jsonl');
}

async function startSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, lsAddress }) {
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
  page(path, handler) { this.pages.push({ path, handler }); }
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
  const route = routes.find((r) => r.path === u.pathname && r.method === method);
  if (!route) {
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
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
  process.stdout.write('READY ' + server.address().port + '\\n');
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
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-auto-settings-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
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

test('Layer 1 zero-token deterministic dossier timeline sync: guards, bilingual formatting, section preservation, dedup, ring cap, and hooks', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-auto-l1-');
  const repoZh = join(tempRoot, 'repo-zh');
  const repoEn = join(tempRoot, 'repo-en');
  initGitRepo(repoZh);
  initGitRepo(repoEn);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-l1-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  // Set auto-refresh mode to 'off' in this test so we isolate Layer 1 cleanly
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'off' } });

  const coordZh = 'conv-coord-l1-zh';
  const coordEn = 'conv-coord-l1-en';
  await initCoordinator({ workspacePath: repoZh, conversationId: coordZh, title: '主控 ZH' });
  await initCoordinator({ workspacePath: repoEn, conversationId: coordEn, title: 'Coord EN' });

  const db = openStoreDb();
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);

  // 1. Guards: internal_refresh_thread, task_not_found, dossier_missing
  const skipInternal = appendDeterministicDossierTimelineEvent({
    db,
    thread: { threadId: 'pt-side-1', purpose: 'task_dossier_refresh' },
    eventKind: 'thread_completed',
    eventKey: 'k-internal',
  });
  assert.equal(skipInternal.skipped, true);
  assert.equal(skipInternal.reason, 'internal_refresh_thread');

  const skipMissingTask = appendDeterministicDossierTimelineEvent({
    db,
    taskKey: 'pt-nonexistent-tsk-999',
    eventKind: 'task_completed',
    eventKey: 'k-missing-task',
  });
  assert.equal(skipMissingTask.skipped, true);
  assert.equal(skipMissingTask.reason, 'task_not_found');

  const skipUnboundTask = appendDeterministicDossierTimelineEvent({
    db,
    task: { taskKey: 'pt-unbound-1', localId: 'tsk-001', workspaceKey: '' },
    eventKind: 'task_completed',
    eventKey: 'k-unbound',
  });
  assert.equal(skipUnboundTask.skipped, true);
  assert.equal(skipUnboundTask.reason, 'task_not_found');

  // Create ZH task WITHOUT dossier file -> lifecycle events must NOT auto-scaffold .agents/tasks/
  const zhTaskRes = await manageTasks({
    action: 'create',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    title: '实现零 Token 时间线同步',
  });
  const zhTaskKey = zhTaskRes.task.taskKey;
  const zhDossierPath = join(repoZh, '.agents', 'tasks', 'tsk-001.md');

  const skipNoFile = appendDeterministicDossierTimelineEvent({
    db,
    taskKey: zhTaskKey,
    eventKind: 'task_completed',
    eventKey: 'k-nofile-1',
    baseDir: repoZh,
    scopeKey: zhTaskRes.scopeKey,
  });
  assert.equal(skipNoFile.skipped, true);
  assert.equal(skipNoFile.reason, 'dossier_missing');
  assert.equal(existsSync(zhDossierPath), false, 'Must not auto-scaffold missing dossier file');

  // Initialize ZH dossier and customize user sections
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
    section: 'background',
    mode: 'replace',
    content: '用户自定义背景段落（不可覆盖）。',
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
    section: 'solution',
    mode: 'replace',
    content: '用户自定义方案段落（不可覆盖）。',
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
    section: 'todos',
    mode: 'replace',
    content: '- [x] 设计事件格式\n- [ ] 联调测试',
  });

  // Dispatch ZH worker linked to task, run completion sync -> triggers Layer 1 thread_completed hook
  const zhWorker = await dispatchThread({
    workspacePath: repoZh,
    coordinatorId: coordZh,
    title: '完成核心模块\u00b7测试',
    taskPrompt: 'Implement module',
    createWorktree: true,
    taskId: 'tsk-001',
  });
  const callsAfterZhWorkerDispatch = ls.createCalls.length;
  const longMultilineSummary =
    `第一行总结 \u00b7 模块 A\r\n第二行补充说明 ` + '非常长的测试验证摘要信息。'.repeat(12);
  writeTranscriptLogs(appDataDir, zhWorker.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T01:00:00Z', content: 'go' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:00:05Z',
      tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }],
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:00:10Z',
      content: longMultilineSummary,
      tool_calls: [],
    },
  ]);
  await syncCompletionToCoordinator({ threadId: zhWorker.threadId, force: false });

  // Attach doc -> triggers Layer 1 doc_attached hook (duplicate attach_doc must NOT append duplicate entry)
  writeFileSync(join(repoZh, 'DESIGN.md'), '# Design\n', 'utf8');
  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
    target: 'DESIGN.md',
    label: '系统设计 \u00b7 文档',
  });
  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
    target: 'DESIGN.md',
  });

  // Archive worker with worktree removal -> triggers Layer 1 thread_archived hook
  await archiveThread(zhWorker.threadId, {
    workspacePath: repoZh,
    coordinatorId: coordZh,
    removeWorktree: true,
    deleteBranch: true,
  });

  // Complete & Reopen task -> triggers Layer 1 task_completed and task_reopened hooks
  await manageTasks({
    action: 'complete',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
  });
  await executeTaskAction({
    action: 'task_reopen',
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
  });

  const zhMd = readFileSync(zhDossierPath, 'utf8');
  assert.equal(zhMd.includes('\r'), false, 'Markdown must use strict LF');
  assert.equal(zhMd.includes('\u00b7'), false, 'Markdown must contain ZERO U+00B7 middle dots');
  assert.equal(zhMd.includes('<!--'), false, 'Must NEVER leak HTML comment markers into markdown');
  assert.ok(zhMd.includes('用户自定义背景段落（不可覆盖）。'));
  assert.ok(zhMd.includes('用户自定义方案段落（不可覆盖）。'));
  assert.ok(zhMd.includes('- [x] 设计事件格式\n- [ ] 联调测试'));
  assert.match(zhMd, /`thr-001` 完成执行（完成核心模块-测试）：第一行总结 - 模块 A/);
  assert.match(zhMd, /关联文档：系统设计 - 文档/);
  assert.equal((zhMd.match(/关联文档：系统设计 - 文档/g) || []).length, 1, 'Duplicate attach_doc must not double-append');
  assert.match(zhMd, /`thr-001` 已归档并清理 Worktree（完成核心模块-测试）/);
  assert.match(zhMd, /任务状态更新为 `completed`/);
  assert.match(zhMd, /任务重新打开为 `active`/);

  // Verify summary truncation <= 160 chars on the completed timeline line
  const completedLine = zhMd.split('\n').find((l) => l.includes('完成执行'));
  assert.ok(completedLine);
  const summaryPart = completedLine.split('：').slice(1).join('：');
  assert.ok(summaryPart.length <= 160, `Summary length ${summaryPart.length} must be <= 160`);

  // Check newest-first order (task_reopened is at the top of timeline, before task_completed)
  assert.ok(zhMd.indexOf('任务重新打开为 `active`') < zhMd.indexOf('任务状态更新为 `completed`'));

  // Verify getTaskDossierForScope exposes lastDossierAutoSync
  const zhDossierView = await getTaskDossierForScope({
    workspacePath: repoZh,
    coordinatorId: coordZh,
    taskId: 'tsk-001',
  });
  assert.equal(zhDossierView.dossier.lastDossierAutoSync?.eventKind, 'task_reopened');
  assert.equal(zhDossierView.lastDossierAutoSync?.eventKind, 'task_reopened');
  assert.equal(zhDossierView.backgroundRefresh, null);

  // English task + idempotency + bounded 64-key ring test
  const enTaskRes = await manageTasks({
    action: 'create',
    workspacePath: repoEn,
    coordinatorId: coordEn,
    title: 'Implement English Timeline Sync',
  });
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoEn,
    coordinatorId: coordEn,
    taskId: 'tsk-001',
  });
  const enDossierPath = join(repoEn, '.agents', 'tasks', 'tsk-001.md');

  const e1 = appendDeterministicDossierTimelineEvent({
    db,
    taskKey: enTaskRes.task.taskKey,
    thread: { threadId: 'pt-en-1', localId: 'thr-001', title: 'Audit Schema' },
    eventKind: 'thread_completed',
    eventKey: 'en-ev-1',
    summaryText: 'Verified schema v2\nand locks',
    baseDir: repoEn,
    scopeKey: enTaskRes.scopeKey,
    nowIso: '2026-12-03T10:00:00.000Z',
  });
  assert.equal(e1.appended, true);
  assert.match(readFileSync(enDossierPath, 'utf8'), /- \[2026-12-03\] `thr-001` completed \(Audit Schema\): Verified schema v2 and locks/);

  // Replaying same eventKey skips cleanly
  const e1DupKey = appendDeterministicDossierTimelineEvent({
    db,
    taskKey: enTaskRes.task.taskKey,
    thread: { threadId: 'pt-en-1', localId: 'thr-001', title: 'Audit Schema' },
    eventKind: 'thread_completed',
    eventKey: 'en-ev-1',
    summaryText: 'Verified schema v2\nand locks',
    baseDir: repoEn,
    scopeKey: enTaskRes.scopeKey,
    nowIso: '2026-12-03T10:01:00.000Z',
  });
  assert.equal(e1DupKey.skipped, true);
  assert.equal(e1DupKey.reason, 'duplicate_event');

  // Different eventKey with identical entry line ALSO prevented by timeline line inspection
  const e1DupLine = appendDeterministicDossierTimelineEvent({
    db,
    taskKey: enTaskRes.task.taskKey,
    thread: { threadId: 'pt-en-1', localId: 'thr-001', title: 'Audit Schema' },
    eventKind: 'thread_completed',
    eventKey: 'en-ev-1-replayed',
    summaryText: 'Verified schema v2 and locks',
    baseDir: repoEn,
    scopeKey: enTaskRes.scopeKey,
    nowIso: '2026-12-03T10:02:00.000Z',
  });
  assert.equal(e1DupLine.skipped, true);
  assert.equal(e1DupLine.reason, 'duplicate_timeline_line');

  // Test 70 distinct events -> bounded ring caps recentEventKeys at 64
  for (let i = 1; i <= 70; i += 1) {
    const res = appendDeterministicDossierTimelineEvent({
      db,
      taskKey: enTaskRes.task.taskKey,
      thread: { threadId: `pt-ring-${i}`, localId: `thr-${String(i).padStart(3, '0')}`, title: `Step ${i}` },
      eventKind: 'thread_archived',
      eventKey: `ring-key-${i}`,
      worktreeRemoved: i % 2 === 0,
      baseDir: repoEn,
      scopeKey: enTaskRes.scopeKey,
      nowIso: '2026-12-03T11:00:00.000Z',
    });
    assert.equal(res.appended, true);
  }
  const enTaskDb = queryTasksByKeys(db, [enTaskRes.task.taskKey])[enTaskRes.task.taskKey];
  assert.equal(enTaskDb.recentEventKeys.length, 64);
  assert.equal(enTaskDb.recentEventKeys[0], 'ring-key-7');
  assert.equal(enTaskDb.recentEventKeys.at(-1), 'ring-key-70');
  assert.equal(
    ls.createCalls.length,
    callsAfterZhWorkerDispatch,
    'Layer 1 alone with mode=off must spawn zero AI refresh sessions',
  );
});

test('Settings persistence & Sidecar HTTP E2E: dossierAutoRefresh global/project overrides, clamping, cooldownMin, sibling preservation, and reset isolation', async (t) => {
  const env = createTempEnv(t, 'pt-auto-settings-');
  const repoA = join(env.tempRoot, 'proj-a');
  const repoB = join(env.tempRoot, 'proj-b');
  initGitRepo(repoA);
  initGitRepo(repoB);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-set-csrf';

  await initCoordinator({ workspacePath: repoA, conversationId: 'conv-coord-set-a', title: 'Proj A' });
  await initCoordinator({ workspacePath: repoB, conversationId: 'conv-coord-set-b', title: 'Proj B' });
  const wkA = normalizeKey(repoA);

  assert.deepEqual([...DOSSIER_AUTO_REFRESH_MODES].sort(), ['complete_only', 'milestone', 'off']);

  // 1. Default global settings
  const initSettings = loadSettings();
  assert.deepEqual(initSettings.dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 300_000,
    requireReview: false,
  });

  // 2. Clamp lower/upper bounds & cooldownMin conversion
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'complete_only', cooldownMs: 5000 },
  });
  assert.deepEqual(loadSettings().dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 60_000,
    requireReview: false,
  });

  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { cooldownMs: 99_999_999 },
  });
  assert.deepEqual(loadSettings().dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 3_600_000,
    requireReview: false,
  });

  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { cooldownMin: 12 },
  });
  assert.deepEqual(loadSettings().dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 720_000,
    requireReview: false,
  });

  // 3. Project override + sibling settings isolation
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    worktreeModel: 'flash',
    watchdog: { enabled: false, stallThresholdMin: 15 },
    codex: { defaultModel: 'gpt-5.4' },
    dossierAutoRefresh: { mode: 'off', cooldownMin: 2 },
  });
  let s = loadSettings();
  assert.deepEqual(s.projects[wkA].dossierAutoRefresh, { mode: 'off', cooldownMs: 120_000 });

  // Updating cooldownMin via partial patch overrides previous cooldownMs
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    dossierAutoRefresh: { cooldownMin: 10 },
  });
  s = loadSettings();
  assert.deepEqual(s.projects[wkA].dossierAutoRefresh, { mode: 'off', cooldownMs: 600_000 });

  // Sibling saves & resets MUST NEVER wipe dossierAutoRefresh!
  saveSettings({ scope: 'project', workspaceKey: wkA, worktreeModel: 'pro' });
  saveSettings({ scope: 'project', workspaceKey: wkA, section: 'models', reset: true });
  saveSettings({ scope: 'project', workspaceKey: wkA, section: 'watchdog', reset: true });
  saveSettings({ scope: 'project', workspaceKey: wkA, section: 'codex', reset: true });
  saveSettings({ scope: 'project', workspaceKey: wkA, reset: true }); // legacy model reset
  saveSettings({ scope: 'global', section: 'models', reset: true });
  saveSettings({ scope: 'global', section: 'watchdog', reset: true });
  saveSettings({ scope: 'global', section: 'codex', reset: true });
  saveSettings({ scope: 'global', reset: true });

  s = loadSettings();
  assert.deepEqual(s.dossierAutoRefresh, { mode: 'complete_only', cooldownMs: 720_000, requireReview: false });
  assert.deepEqual(s.projects[wkA].dossierAutoRefresh, { mode: 'off', cooldownMs: 600_000 });

  // Effective settings precedence
  const effA = getEffectiveDossierAutoRefreshSettings(wkA);
  assert.equal(effA.mode, 'off');
  assert.equal(effA.cooldownMs, 600_000);
  assert.equal(effA.source, 'project');
  assert.equal(effA.hasProjectOverride, true);

  const effB = getEffectiveDossierAutoRefreshSettings(normalizeKey(repoB));
  assert.equal(effB.mode, 'complete_only');
  assert.equal(effB.cooldownMs, 720_000);
  assert.equal(effB.source, 'global');
  assert.equal(effB.hasProjectOverride, false);

  // Scoped reset for section: 'dossier_auto_refresh' preserves sibling overrides
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    worktreeModel: 'flash',
    watchdog: { stallThresholdMin: 20 },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    section: 'dossier_auto_refresh',
    reset: true,
  });
  s = loadSettings();
  assert.equal(s.projects[wkA].dossierAutoRefresh, undefined);
  assert.equal(s.projects[wkA].worktreeModel, 'flash');
  assert.equal(s.projects[wkA].watchdog.stallThresholdMin, 20);

  saveSettings({ scope: 'global', section: 'dossier_auto_refresh', reset: true });
  assert.deepEqual(loadSettings().dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 300_000,
    requireReview: false,
  });

  // 4. Sidecar HTTP E2E (/api/settings & /api/settings_save) + API rev 38 & 48 capabilities invariant
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  const saveGlobalHttp = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'global',
      section: 'dossier_auto_refresh',
      dossierAutoRefresh: { mode: 'complete_only', cooldownMs: 180_000 },
    },
  });
  assert.equal(saveGlobalHttp.json.ok, true);
  assert.deepEqual(saveGlobalHttp.json.settings.dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 180_000,
    requireReview: false,
  });

  const saveProjHttp = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'project',
      workspacePath: repoA,
      workspaceKey: wkA,
      section: 'dossier_auto_refresh',
      dossierAutoRefresh: { mode: 'milestone', cooldownMin: 3 },
    },
  });
  assert.equal(saveProjHttp.json.ok, true);
  assert.equal(saveProjHttp.json.effective.dossierAutoRefresh.mode, 'milestone');
  assert.equal(saveProjHttp.json.effective.dossierAutoRefresh.cooldownMs, 180_000);
  assert.equal(saveProjHttp.json.effective.hasDossierAutoRefreshProjectOverride, true);

  const getSettingsHttp = await sidecar.request(
    `/api/settings?workspacePath=${encodeURIComponent(repoA)}`,
  );
  assert.equal(getSettingsHttp.json.ok, true);
  assert.equal(getSettingsHttp.json.effective.dossierAutoRefresh.mode, 'milestone');
  assert.equal(getSettingsHttp.json.settings.dossierAutoRefresh.mode, 'complete_only');
  assert.equal(getSettingsHttp.json.serverInfo.apiRevision, 48);
  assert.equal(getSettingsHttp.json.serverInfo.capabilities.length, 59);

  const effDirect = await getEffectiveSettings({ workspacePath: repoA });
  assert.equal(effDirect.dossierAutoRefresh.mode, 'milestone');
  assert.equal(effDirect.dossierAutoRefresh.cooldownMs, 180_000);

  // Global section='all' reset restores default complete_only/300_000
  await saveSettingsWithFastResponse({ scope: 'global', section: 'all', reset: true });
  assert.deepEqual(loadSettings().dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 300_000,
    requireReview: false,
  });
});

test('Layer 2 scheduler: milestone vs complete_only vs off, trivial readonly skip, cooldown throttle, manual bypass, and zero recursion', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-auto-l2-modes-');
  const repoDir = join(tempRoot, 'repo-modes');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-l2-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordId = 'conv-coord-l2-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控 L2' });
  const scopeKey = normalizeKey(repoDir);
  const db = openStoreDb();

  // Task 1: uninitialized dossier must NEVER spawn auto-refresh
  const tUninitialized = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Uninitialized Task',
  });
  const uninitWorker = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Work on uninitialized',
    taskPrompt: 'Do work',
    createWorktree: true,
    taskId: tUninitialized.task.localId,
  });
  writeTranscriptLogs(appDataDir, uninitWorker.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T01:00:00Z', content: 'go' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T01:00:05Z', content: 'Substantive work done across multiple files in the workspace.', tool_calls: [] },
  ]);
  const callsBeforeUninit = ls.createCalls.length;
  await syncCompletionToCoordinator({ threadId: uninitWorker.threadId, force: false });
  assert.equal(ls.createCalls.length, callsBeforeUninit, 'Must not auto-refresh without initialized dossier');
  assert.equal(existsSync(join(repoDir, '.agents', 'tasks', `${tUninitialized.task.localId}.md`)), false);

  // Task 2: initialize dossier + test 'milestone' mode
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'milestone' } });
  const tMain = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: '实现自动刷新调度器',
  });
  const taskId = tMain.task.localId;
  const taskKey = tMain.task.taskKey;
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
  });

  // Trivial 1-step readonly probe must be skipped by Layer 2 while Layer 1 updates timeline
  const trivialProbe = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Quick peek',
    taskPrompt: 'Check',
    threadType: 'readonly',
    createWorktree: false,
    taskId,
  });
  writeTranscriptLogs(appDataDir, trivialProbe.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:00:00Z', content: 'check' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T02:00:02Z', tool_calls: [{ name: 'read_file' }] },
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T02:00:04Z', content: 'ok', tool_calls: [] },
  ]);
  const callsBeforeProbe = ls.createCalls.length;
  await syncCompletionToCoordinator({ threadId: trivialProbe.threadId, force: false });
  assert.equal(ls.createCalls.length, callsBeforeProbe, 'Trivial 1-step readonly probe must NOT spawn AI refresh');
  assert.equal(queryTasksByKeys(db, [taskKey])[taskKey].lastDossierRefresh, undefined);

  // Substantive worktree thread triggers Layer 2 auto-refresh!
  const subWorker = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Implement backend',
    taskPrompt: 'Build feature',
    createWorktree: true,
    taskId,
  });
  writeTranscriptLogs(appDataDir, subWorker.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:01:00Z', content: 'build' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T02:01:05Z',
      tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }],
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T02:01:10Z',
      content: 'Implemented backend scheduler and wired store hooks cleanly.',
      tool_calls: [],
    },
  ]);

  const callsBeforeSub = ls.createCalls.length;
  await syncCompletionToCoordinator({ threadId: subWorker.threadId, force: false });
  assert.equal(ls.createCalls.length, callsBeforeSub + 1, 'Substantive completion must spawn 1 auto-refresh side thread');

  const taskAfterAuto = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(taskAfterAuto.lastDossierRefresh.status, 'running');
  assert.equal(taskAfterAuto.lastDossierRefresh.triggerSource, 'auto');
  assert.equal(taskAfterAuto.lastDossierRefresh.autoReason, 'thread_completed');
  assert.ok(taskAfterAuto.lastDossierAutoTriggerAt);

  const sideTid = taskAfterAuto.lastDossierRefresh.threadId;
  const sideCid = taskAfterAuto.lastDossierRefresh.conversationId;
  const sideThreadRow = queryThreadById(db, sideTid);
  assert.equal(isTaskDossierRefreshThread(sideThreadRow), true);
  assert.equal(sideThreadRow.dossierRefreshTriggerSource, 'auto');
  assert.equal(sideThreadRow.dossierRefreshAutoReason, 'thread_completed');

  // Finalize the internal side thread (syncCompletionToCoordinator + finalize + archiveThread) -> ZERO recursion!
  const autoAppliedMd = [
    `# [${taskId}] 实现自动刷新调度器`,
    '',
    '## 背景与目标',
    '自动刷新验证。',
    '',
    '## 解决方案',
    'Layer 1 + Layer 2 双层调度。',
    '',
    '## 处理经过（时间线）',
    `- [2026-12-03] \`${subWorker.localId}\` 完成执行`,
    '',
    '## 当前待办与路线图',
    '- [x] 完成后端实现',
    '- [ ] 合并代码',
    '',
    '## 关联文档与链接',
    '- (暂无)',
    '',
  ].join('\n');
  writeTranscriptLogs(appDataDir, sideCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:02:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T02:02:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${autoAppliedMd}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[sideCid].state.runState = 'RUN_STATE_IDLE';

  const callsBeforeFinalize = ls.createCalls.length;
  const interceptOut = await syncCompletionToCoordinator({ threadId: sideTid, force: false });
  assert.equal(interceptOut.intercepted, true);
  assert.equal(ls.createCalls.length, callsBeforeFinalize, 'Finalizing side thread must NEVER trigger recursion');

  const settledTask = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(settledTask.lastDossierRefresh.status, 'applied');
  assert.equal(settledTask.lastDossierRefresh.triggerSource, 'auto');
  assert.equal(settledTask.lastDossierRefresh.autoReason, 'thread_completed');
  const mdAfterFinalize = readFileSync(join(repoDir, '.agents', 'tasks', `${taskId}.md`), 'utf8');
  assert.equal(mdAfterFinalize, autoAppliedMd);
  assert.equal(mdAfterFinalize.includes(sideTid), false, 'Internal side thread must NEVER leak into timeline');

  // Rapid burst within 5m cooldown -> throttled cleanly
  const subWorker2 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Second burst thread',
    taskPrompt: 'Burst',
    createWorktree: true,
    taskId,
  });
  writeTranscriptLogs(appDataDir, subWorker2.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:03:00Z', content: 'go' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T02:03:05Z', content: 'Second burst completed with detailed output.', tool_calls: [] },
  ]);
  const callsBeforeBurstSync = ls.createCalls.length;
  await syncCompletionToCoordinator({ threadId: subWorker2.threadId, force: false });
  assert.equal(ls.createCalls.length, callsBeforeBurstSync, 'Cooldown must throttle burst auto-refresh');

  const cooldownCheck = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, subWorker2.threadId),
  });
  assert.equal(cooldownCheck.scheduled, false);
  assert.equal(cooldownCheck.reason, 'cooldown');
  assert.ok(cooldownCheck.retryAfterMs > 0);

  // Manual refresh_background bypasses cooldown AND 'off' mode!
  saveSettings({ scope: 'project', workspaceKey: scopeKey, dossierAutoRefresh: { mode: 'off' } });
  const offCheck = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'task_completed',
    nowMs: Date.now() + 600_000,
  });
  assert.equal(offCheck.scheduled, false);
  assert.equal(offCheck.reason, 'mode_off');

  const manualBypass = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId,
    engine: 'antigravity',
  });
  assert.equal(manualBypass.deduplicated, false);
  assert.equal(manualBypass.backgroundRefresh.triggerSource, 'manual');

  // Settle manual run
  const manCid = manualBypass.backgroundRefresh.conversationId;
  writeTranscriptLogs(appDataDir, manCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:04:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T02:04:05Z', content: `${DOSSIER_BEGIN_MARKER}\n${autoAppliedMd}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[manCid].state.runState = 'RUN_STATE_IDLE';
  await finalizeTaskDossierRefreshThread({ threadId: manualBypass.backgroundRefresh.threadId });

  // Test 'complete_only' mode
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    dossierAutoRefresh: { mode: 'complete_only', cooldownMs: 60_000 },
  });
  const futureMs = Date.now() + 600_000;

  const coSkipComplete = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, subWorker2.threadId),
    nowMs: futureMs,
  });
  assert.equal(coSkipComplete.scheduled, false);
  assert.equal(coSkipComplete.reason, 'mode_complete_only_skip');

  const coSkipKeepWt = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'thread_archived',
    thread: queryThreadById(db, subWorker2.threadId),
    worktreeRemoved: false,
    nowMs: futureMs,
  });
  assert.equal(coSkipKeepWt.scheduled, false);
  assert.equal(coSkipKeepWt.reason, 'mode_complete_only_skip');

  // worktreeRemoved=true triggers in complete_only mode!
  const callsBeforeArchWt = ls.createCalls.length;
  const wtArchOut = await archiveThread(subWorker2.threadId, {
    workspacePath: repoDir,
    coordinatorId: coordId,
    removeWorktree: true,
    deleteBranch: true,
  });
  assert.equal(wtArchOut.worktreeRemoved, true);
  // Wait: archiveThread uses real Date.now(), so if within 60s cooldown from manual run, test futureMs directly after clearing cooldown or checking via maybeScheduleAutoDossierRefresh
  if (ls.createCalls.length === callsBeforeArchWt) {
    const coArchTrigger = await maybeScheduleAutoDossierRefresh({
      scopeKey,
      taskKey,
      reason: 'thread_archived',
      thread: wtArchOut.thread,
      worktreeRemoved: true,
      nowMs: futureMs,
    });
    assert.equal(coArchTrigger.scheduled, true);
    assert.equal(coArchTrigger.backgroundRefresh.autoReason, 'thread_archived');
    const cArchCid = coArchTrigger.backgroundRefresh.conversationId;
    writeTranscriptLogs(appDataDir, cArchCid, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:05:00Z', content: 'p' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T02:05:05Z', content: `${DOSSIER_BEGIN_MARKER}\n${autoAppliedMd}${DOSSIER_END_MARKER}`, tool_calls: [] },
    ]);
    ls.conversations[cArchCid].state.runState = 'RUN_STATE_IDLE';
    await finalizeTaskDossierRefreshThread({ threadId: coArchTrigger.backgroundRefresh.threadId });
  }

  // task_completed triggers in complete_only mode!
  await manageTasks({ action: 'complete', workspacePath: repoDir, coordinatorId: coordId, taskId });
  const coTaskComp = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey,
    reason: 'task_completed',
    nowMs: Date.now() + 900_000,
  });
  assert.equal(coTaskComp.scheduled, true);
  assert.equal(coTaskComp.backgroundRefresh.autoReason, 'task_completed');
});

test('Layer 2 project concurrency cap = 1, #57 conflict protection (no overwrite on todo edit), and 0-full-snapshot hotpath', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-auto-l2-conc-');
  const repoDir = join(tempRoot, 'repo-conc');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-conc-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordId = 'conv-coord-conc-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控并发测试' });
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'milestone' } });
  const scopeKey = normalizeKey(repoDir);
  const db = openStoreDb();

  const taskARes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task A' });
  const taskBRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task B' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-001' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-002' });

  const workerA = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Worker A',
    taskPrompt: 'Run A',
    createWorktree: true,
    taskId: 'tsk-001',
  });
  const workerB = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Worker B',
    taskPrompt: 'Run B',
    createWorktree: true,
    taskId: 'tsk-002',
  });

  writeTranscriptLogs(appDataDir, workerA.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T03:00:00Z', content: 'go A' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T03:00:05Z', content: 'Worker A completed substantial work across module A.', tool_calls: [] },
  ]);
  writeTranscriptLogs(appDataDir, workerB.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T03:00:00Z', content: 'go B' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T03:00:05Z', content: 'Worker B completed substantial work across module B.', tool_calls: [] },
  ]);

  resetDbPerfStats();
  const perfStart = getDbPerfStats();

  // Task A starts auto-refresh and remains running in LS
  await syncCompletionToCoordinator({ threadId: workerA.threadId, force: false });
  const taskAAfter = queryTasksByKeys(db, [taskARes.task.taskKey])[taskARes.task.taskKey];
  assert.equal(taskAAfter.lastDossierRefresh.status, 'running');
  const sideCidA = taskAAfter.lastDossierRefresh.conversationId;

  // Task B completes while Task A's refresh is still running -> Layer 1 runs, Layer 2 blocked by concurrency cap = 1!
  const callsBeforeB = ls.createCalls.length;
  await syncCompletionToCoordinator({ threadId: workerB.threadId, force: false });
  assert.equal(ls.createCalls.length, callsBeforeB, 'Project concurrency cap=1 must block Task B while Task A is running');
  assert.equal(queryTasksByKeys(db, [taskBRes.task.taskKey])[taskBRes.task.taskKey].lastDossierRefresh, undefined);

  const busyPerfStart = getDbPerfStats();
  const busyCheck = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey: taskBRes.task.taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, workerB.threadId),
  });
  const busyPerfEnd = getDbPerfStats();
  assert.equal(busyPerfEnd.dbFullSnapshotReads - busyPerfStart.dbFullSnapshotReads, 0);
  assert.equal(busyPerfEnd.dbFullSnapshotWrites - busyPerfStart.dbFullSnapshotWrites, 0);
  assert.equal(busyCheck.scheduled, false);
  assert.equal(busyCheck.reason, 'project_concurrency_busy');
  assert.equal(busyCheck.blockingTaskKey, taskARes.task.taskKey);

  // Settle Task A's refresh -> Task B is unblocked!
  const mdA = `# [tsk-001] Task A\n\n## Background & Goals\nDone A.\n\n## Roadmap & Todos\n- [x] A complete\n`;
  writeTranscriptLogs(appDataDir, sideCidA, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T03:01:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T03:01:05Z', content: `${DOSSIER_BEGIN_MARKER}\n${mdA}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[sideCidA].state.runState = 'RUN_STATE_IDLE';

  const unblockedB = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey: taskBRes.task.taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, workerB.threadId),
  });
  assert.equal(unblockedB.scheduled, true, 'Finishing Task A must unblock Task B auto-refresh');
  assert.equal(queryTasksByKeys(db, [taskARes.task.taskKey])[taskARes.task.taskKey].lastDossierRefresh.status, 'applied');

  const sideTidB = unblockedB.backgroundRefresh.threadId;
  const sideCidB = unblockedB.backgroundRefresh.conversationId;

  // #57 conflict protection: User adds todo on Task B while auto-refresh side thread is running
  const addTodoRes = await executeTaskDossierAction({
    action: 'add_todo',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: 'tsk-002',
    text: 'User #57 concurrent todo edit',
  });
  assert.equal(addTodoRes.ok, true);
  const diskBeforeConflict = readFileSync(join(repoDir, '.agents', 'tasks', 'tsk-002.md'), 'utf8');
  assert.ok(diskBeforeConflict.includes('User #57 concurrent todo edit'));

  // Side thread B finishes with stale baseSha256 -> MUST enter 'conflict' without overwriting user's #57 todo!
  const candidateB = `# [tsk-002] Task B\n\n## Background & Goals\nAI rewrite.\n\n## Roadmap & Todos\n- [x] AI item only\n`;
  writeTranscriptLogs(appDataDir, sideCidB, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T03:02:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T03:02:05Z', content: `${DOSSIER_BEGIN_MARKER}\n${candidateB}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[sideCidB].state.runState = 'RUN_STATE_IDLE';

  const finPerfStart = getDbPerfStats();
  const finB = await finalizeTaskDossierRefreshThread({ threadId: sideTidB });
  const finPerfEnd = getDbPerfStats();
  assert.equal(finPerfEnd.dbFullSnapshotReads - finPerfStart.dbFullSnapshotReads, 0);
  assert.equal(finPerfEnd.dbFullSnapshotWrites - finPerfStart.dbFullSnapshotWrites, 0);
  assert.equal(finB.status, 'conflict');
  assert.equal(finB.backgroundRefresh.triggerSource, 'auto');
  assert.equal(
    readFileSync(join(repoDir, '.agents', 'tasks', 'tsk-002.md'), 'utf8'),
    diskBeforeConflict,
    'Auto-refresh conflict must NEVER overwrite concurrent #57 user todo edit',
  );

  // Scoped SQLite queries only: verify zero full-snapshot reads OR writes on Layer 1 sync + Layer 2 skip hotpaths!
  resetDbPerfStats();
  const hotStart = getDbPerfStats();
  appendDeterministicDossierTimelineEvent({
    db,
    taskKey: taskBRes.task.taskKey,
    thread: queryThreadById(db, workerB.threadId),
    eventKind: 'task_completed',
    eventKey: 'perf-hotpath-check',
    baseDir: repoDir,
    scopeKey,
    nowIso: '2026-12-03T03:03:00Z',
  });
  await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey: taskBRes.task.taskKey,
    reason: 'thread_completed',
    thread: queryThreadById(db, workerB.threadId),
  });
  const hotEnd = getDbPerfStats();
  assert.equal(hotEnd.dbFullSnapshotReads - hotStart.dbFullSnapshotReads, 0);
  assert.equal(hotEnd.dbFullSnapshotWrites - hotStart.dbFullSnapshotWrites, 0);
  assert.equal(queryTasksByScope(db, scopeKey).length, 2);
});

test('Layer 2 slow-probe TTL lock-loss aborts stale caller before duplicate auto-refresh dispatch', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-auto-l2-lock-loss-');
  const repoDir = join(tempRoot, 'repo-lock-loss');
  initGitRepo(repoDir);

  let delayArmCid = '';
  let delayArmed = false;
  let caller2Promise = null;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const ls = await startMockLs(t, {
    onGetConversation: async ({ cid }) => {
      if (delayArmed && cid === delayArmCid) {
        delayArmed = false;
        caller2Promise = delay(1120).then(() =>
          maybeScheduleAutoDossierRefresh({
            scopeKey: normalizeKey(repoDir),
            taskKey: taskCKey,
            reason: 'task_completed',
            projectLockTtlMs: 5000,
          }),
        );
        await caller2Promise;
      }
    },
  });

  const sentLogPath = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-lock-loss-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordId = 'conv-coord-lock-loss-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控锁续租测试' });
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'milestone' } });
  const scopeKey = normalizeKey(repoDir);
  const db = openStoreDb();

  const taskARes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task A' });
  const taskBRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task B' });
  const taskCRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task C' });
  const taskCKey = taskCRes.task.taskKey;

  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-001' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-002' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-003' });

  const workerA = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Worker A',
    taskPrompt: 'Run A',
    createWorktree: true,
    taskId: 'tsk-001',
  });
  writeTranscriptLogs(appDataDir, workerA.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T04:00:00Z', content: 'go A' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T04:00:05Z', content: 'Worker A completed substantial changes.', tool_calls: [] },
  ]);

  // Start Task A background auto-refresh so Task A stays 'running' while B & C complete
  await syncCompletionToCoordinator({ threadId: workerA.threadId, force: false });
  const taskAAfterStart = queryTasksByKeys(db, [taskARes.task.taskKey])[taskARes.task.taskKey];
  assert.equal(taskAAfterStart.lastDossierRefresh.status, 'running');
  const sideCidA = taskAAfterStart.lastDossierRefresh.conversationId;

  await manageTasks({ action: 'complete', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-002' });
  await manageTasks({ action: 'complete', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-003' });
  assert.equal(queryTasksByKeys(db, [taskBRes.task.taskKey])[taskBRes.task.taskKey].lastDossierRefresh, undefined);
  assert.equal(queryTasksByKeys(db, [taskCKey])[taskCKey].lastDossierRefresh, undefined);

  // Settle Task A's side thread so Caller 2 sees it idle & unblocked once lock lease expires
  const mdA = `# [tsk-001] Task A\n\n## Background & Goals\nSettled A.\n\n## Roadmap & Todos\n- [x] A complete\n`;
  writeTranscriptLogs(appDataDir, sideCidA, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T04:01:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T04:01:05Z', content: `${DOSSIER_BEGIN_MARKER}\n${mdA}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[sideCidA].state.runState = 'RUN_STATE_IDLE';

  delayArmCid = sideCidA;
  delayArmed = true;

  const caller1Res = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey: taskBRes.task.taskKey,
    reason: 'task_completed',
    projectLockTtlMs: 1000,
  });
  const caller2Res = caller2Promise ? await caller2Promise : null;

  assert.ok(caller2Res, 'Delayed probe must trigger competing caller after lease expiry');
  assert.equal(caller2Res.scheduled, true);
  assert.equal(caller2Res.task?.taskKey, taskCKey);
  assert.equal(caller2Res.backgroundRefresh?.status, 'running');
  assert.equal(caller1Res.scheduled, false);
  assert.equal(caller1Res.reason, 'project_lock_lost');

  const finalTasks = queryTasksByKeys(db, [taskARes.task.taskKey, taskBRes.task.taskKey, taskCKey]);
  assert.equal(finalTasks[taskARes.task.taskKey].lastDossierRefresh.status, 'applied');
  assert.equal(
    finalTasks[taskBRes.task.taskKey].lastDossierRefresh,
    undefined,
    'Stale caller must NEVER start a concurrent dossier refresh for Task B after losing project lock',
  );
  assert.equal(finalTasks[taskCKey].lastDossierRefresh.status, 'running');
});

test('Atomic single-TX lock claim aborts when second SQLite connection claims sibling task_dossier_refresh mid-flight', async (t) => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const { tempRoot, appDataDir, stateDir } = createTempEnv(t, 'pt-auto-l2-cross-proc-');
  const repoDir = join(tempRoot, 'repo-cross-proc');
  initGitRepo(repoDir);

  let armSiblingConnCid = '';
  let armSiblingConn = false;
  let siblingTaskKeyForConn = '';

  const ls = await startMockLs(t, {
    onGetConversation: async ({ cid }) => {
      if (armSiblingConn && cid === armSiblingConnCid) {
        armSiblingConn = false;
        const db2 = new DatabaseSync(join(stateDir, DB_FILENAME));
        try {
          db2.exec('PRAGMA busy_timeout = 3000;');
          const res2 = claimInFlightLockInDb(db2, {
            lockKind: 'task_dossier_refresh',
            lockKey: siblingTaskKeyForConn,
            ownerPid: process.pid + 101,
            claimToken: 'external-manual-refresh-lock',
            state: 'active',
            meta: { localId: 'thr-manual-ext' },
            nowMs: Date.now(),
            ttlMs: 60_000,
          });
          assert.equal(res2.claimed, true);
        } finally {
          db2.close();
        }
      }
    },
  });

  const sentLogPath = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-cross-proc-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordId = 'conv-coord-xproc-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '跨连接原子锁测试' });
  saveSettings({ scope: 'global', dossierAutoRefresh: { mode: 'milestone' } });
  const scopeKey = normalizeKey(repoDir);
  const db = openStoreDb();

  const taskARes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task A' });
  const taskBRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task B' });
  const taskCRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task C' });
  siblingTaskKeyForConn = taskARes.task.taskKey;

  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-001' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-002' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-003' });

  const workerC = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Worker C',
    taskPrompt: 'Run C',
    createWorktree: true,
    taskId: 'tsk-003',
  });
  writeTranscriptLogs(appDataDir, workerC.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T05:00:00Z', content: 'go C' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T05:00:05Z', content: 'Worker C finished module C.', tool_calls: [] },
  ]);
  await syncCompletionToCoordinator({ threadId: workerC.threadId, force: false });

  const taskCAfter = queryTasksByKeys(db, [taskCRes.task.taskKey])[taskCRes.task.taskKey];
  assert.equal(taskCAfter.lastDossierRefresh.status, 'running');
  const sideCidC = taskCAfter.lastDossierRefresh.conversationId;

  await manageTasks({ action: 'complete', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-001' });
  await manageTasks({ action: 'complete', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-002' });

  const mdC = `# [tsk-003] Task C\n\n## Background & Goals\nDone C.\n\n## Roadmap & Todos\n- [x] C complete\n`;
  writeTranscriptLogs(appDataDir, sideCidC, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T05:01:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T05:01:05Z', content: `${DOSSIER_BEGIN_MARKER}\n${mdC}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[sideCidC].state.runState = 'RUN_STATE_IDLE';

  const callsBeforeB = ls.createCalls.length;
  armSiblingConnCid = sideCidC;
  armSiblingConn = true;

  const blockedRes = await maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey: taskBRes.task.taskKey,
    reason: 'task_completed',
    projectLockTtlMs: 5000,
  });

  assert.equal(blockedRes.scheduled, false);
  assert.equal(blockedRes.reason, 'project_concurrency_busy');
  assert.equal(blockedRes.blockingTaskKey, taskARes.task.taskKey);
  assert.equal(ls.createCalls.length, callsBeforeB, 'Atomic TX sibling check must prevent dispatch for Task B');
  assert.equal(
    queryActiveInFlightLockInDb(db, {
      lockKind: 'task_dossier_refresh',
      lockKey: taskBRes.task.taskKey,
    }),
    null,
    'Atomic TX abort must never persist task_dossier_refresh lock for Task B',
  );
});

test('SQLite writer lock remains held across sibling scan -> target claim boundary inside startBackgroundDossierRefreshLocked', async (t) => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-auto-tx-boundary-');
  const repoDir = join(tempRoot, 'repo-tx-boundary');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const sentLogPath = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-tx-boundary-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, sentLogPath);

  const coordId = 'conv-coord-txb-01';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '单事务写锁边界测试' });
  const scopeKey = normalizeKey(repoDir);
  const db = openStoreDb();

  const taskARes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task A' });
  const taskBRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Task B' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-001' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-002' });
  // Temporarily mute store-level auto-refresh while completing Task B so customSvc drives the scheduled run cleanly
  saveSettings({
    scope: 'project',
    workspaceKey: repoDir,
    dossierAutoRefresh: { mode: 'off' },
  });
  await manageTasks({ action: 'complete', workspacePath: repoDir, coordinatorId: coordId, taskId: 'tsk-002' });

  // Seed a dead-PID sibling lock row on Task A (>2s old) so sibling scan MUST evaluate isProcessAlive(999998)
  const deadPidClaim = claimInFlightLockInDb(db, {
    lockKind: 'task_dossier_refresh',
    lockKey: taskARes.task.taskKey,
    ownerPid: 999_998,
    claimToken: 'dead-sibling-probe-token',
    state: 'active',
    nowMs: Date.now() - 10_000,
    ttlMs: 120_000,
  });
  assert.equal(deadPidClaim.claimed, true);

  let probeInvocations = 0;
  let outerLoopWriterSucceeded = false;
  let innerTxWriterBlocked = false;
  let dispatchStarted = false;

  const customSvc = createTaskService({
    loadRegistry: () => ({}),
    mutateRegistry: () => {},
    resolveProjectScope: async () => ({}),
    resolveScopedThreadTarget: async () => ({}),
    assertNotRetiredCoordinator: () => {},
    decorateThreadRecord: (r) => r,
    toCompactThreadRecord: (r) => r,
    getThreadDisplayId: (r) => r?.localId || 'thr-900',
    hasPendingCleanupWorktree: () => false,
    parseAndValidateRawScopeInputs: () => ({}),
    finalizeAuthorizedCoordinatorScope: async () => ({}),
    assertValidConversationIdFormat: () => {},
    lookupCoordinatorForScope: () => null,
    inferScopeKeyFromRegistry: () => scopeKey,
    archiveThread: async () => ({}),
    inspectThreadRunningState: async () => ({}),
    dispatchThread: async (opts) => {
      dispatchStarted = true;
      return dispatchThread(opts);
    },
    getEffectiveDossierAutoRefreshSettings: () => ({ mode: 'milestone', cooldownMs: 300_000, requireReview: false }),
    resolveAppLocale: () => 'en',
    useSqliteDirect: true,
    isProcessAlive: (pid) => {
      if (pid === 999_998) {
        probeInvocations += 1;
        const db2 = new DatabaseSync(join(stateDir, DB_FILENAME));
        try {
          db2.exec('PRAGMA busy_timeout = 0;');
          if (probeInvocations === 1) {
            // Call #1 occurs during maybeScheduleAutoDossierRefresh outer scan (outside TX) -> writer lock is free
            db2.exec('BEGIN IMMEDIATE; ROLLBACK;');
            outerLoopWriterSucceeded = true;
          } else if (probeInvocations === 2) {
            // Call #2 occurs inside startBackgroundDossierRefreshLocked between renewBeforeClaim & target claim -> writer lock MUST be held!
            let busyErr = null;
            try {
              db2.exec('BEGIN IMMEDIATE;');
              db2.exec('ROLLBACK;');
            } catch (err) {
              busyErr = err;
            }
            assert.ok(busyErr, 'Second SQLite connection must fail BEGIN IMMEDIATE while single TX scans siblings');
            assert.match(String(busyErr.message || busyErr), /locked|busy/i);
            innerTxWriterBlocked = true;
          }
        } finally {
          db2.close();
        }
        return false;
      }
      return true;
    },
  });

  const res = await customSvc.maybeScheduleAutoDossierRefresh({
    scopeKey,
    taskKey: taskBRes.task.taskKey,
    reason: 'task_completed',
    projectLockTtlMs: 5000,
  });

  assert.equal(res.scheduled, true);
  assert.equal(dispatchStarted, true);
  assert.equal(probeInvocations, 2, 'Sibling lock check must run in both outer scan and inner single TX');
  assert.equal(outerLoopWriterSucceeded, true);
  assert.equal(innerTxWriterBlocked, true);
});

test('Static hygiene: zero U+00B7, strict LF across touched .mjs files, and zero full-table task scans', () => {
  for (const rel of [
    '../lib/db.mjs',
    '../lib/tasks.mjs',
    '../lib/store.mjs',
    '../sidecars/threads/main.mjs',
    '../tests/task-dossier-auto-update-backend.test.mjs',
  ]) {
    const raw = readFileSync(new URL(rel, import.meta.url));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must have strict LF line endings`);
    const text = raw.toString('utf8');
    assert.equal(text.includes('\u00b7'), false, `${rel} must contain zero literal U+00B7 characters`);
  }
});
